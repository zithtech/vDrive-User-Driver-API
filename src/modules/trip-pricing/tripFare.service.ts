import { logger } from '../../shared/logger';
import { TripStatus } from '../../enums/trip.enums';
import { ActorType, TripEventType } from '../../enums/triptransaction.enums';
import { TripSocketEvent } from '../../sockets/socket.types';
import { emitTripUpdate } from '../../sockets/socket';
import { TripTransactionService } from '../triptransactions/triptransaction.service';
import { routeLeg } from '../pricing/timeBasedPricing.client';
import type { Trip } from '../trip/trip.model';
import { activeSeconds, calculateFinalFare, rideFarePaise, secondsBetween, type LockedRates } from './fareEngine';
import { TripFareRepository as Repo, type DayHaltRow, type EstimateRow } from './tripFare.repository';

/** Ride is under way: the timer runs (normal waiting included). */
export const RUNNING_STATUSES: string[] = [
  TripStatus.LIVE,
  TripStatus.DESTINATION_REACHED,
  TripStatus.WAITING,
  TripStatus.RETURN_STARTED,
  TripStatus.RETURN_REACHED,
];

/** Fields only the pricing engine may change on a time-based trip. */
const LOCKED_FIELDS = [
  'base_fare',
  'total_fare',
  'driver_allowance',
  'waiting_charges',
  'day_halt_charges',
  'additional_charges',
  'discount',
  'paid_amount',
];

export interface Actor {
  id?: string | null;
  role?: string | null;
}

const fail = (statusCode: number, message: string, code?: string) => ({ statusCode, message, ...(code && { code }) });
const rupees = (paise: number) => Math.round(paise) / 100;
const isTimeBased = (t: Pick<Trip, 'pricing_model'> | null | undefined) => t?.pricing_model === 'time_based';

const ratesOf = (est: EstimateRow | null): LockedRates => {
  const r = est?.snapshot?.rates;
  if (!r) throw fail(500, 'Trip has no locked pricing rates');
  return {
    hourly_rate_paise: Number(r.hourly_rate_paise),
    pickup_rate_paise_per_min: Number(r.pickup_rate_paise_per_min),
    day_halt_enabled: !!r.day_halt_enabled,
    day_halt_amount_paise: Number(r.day_halt_amount_paise),
  };
};
const taxPercentages = (est: EstimateRow | null): number[] =>
  (est?.snapshot?.taxes ?? []).map((t: any) => Number(t.percentage)).filter((p: number) => Number.isFinite(p) && p > 0);

const chargedHalts = (halts: DayHaltRow[]) =>
  halts.filter((h) => h.approval_status === 'APPROVED' && h.charge_status === 'CHARGEABLE');

const assertDriver = (trip: Trip, actor?: Actor) => {
  if (!actor?.id) return; // legacy unauthenticated route; ownership is enforced on the new routes
  if (actor.role !== 'driver' || String(trip.driver_id) !== String(actor.id)) {
    throw fail(403, 'Only the assigned driver can do this');
  }
};

const log = (trip: Trip, event: TripEventType, notes: string, metadata: Record<string, unknown>, prev?: Trip | null, actorType = ActorType.Driver) =>
  TripTransactionService.logEvent({
    trip_id: trip.trip_id!,
    event_type: event,
    actor_type: actorType,
    actor_id: actorType === ActorType.Driver ? (trip.driver_id ?? null) : null,
    currentSnapshot: trip,
    previousSnapshot: prev ?? null,
    notes,
    metadata,
  }).catch((e: any) => logger.error(`trip pricing event log failed: ${e.message}`));

const emit = (trip: Trip, event: TripSocketEvent, fare: unknown) => {
  try {
    emitTripUpdate(trip.trip_id!, event, { tripId: trip.trip_id!, status: trip.trip_status, trip, fare });
    // Older app builds only listen for TRIP_UPDATED
    if (event !== TripSocketEvent.RIDE_FARE_FINALIZED) {
      emitTripUpdate(trip.trip_id!, TripSocketEvent.TRIP_UPDATED, { tripId: trip.trip_id!, status: trip.trip_status, trip });
    }
  } catch (e: any) {
    logger.error(`trip pricing emit failed: ${e.message}`);
  }
};

export const TripFareService = {
  isTimeBased,

  /**
   * Driver accepted: record where they started, then lock the ESTIMATED pickup allowance at the trip's
   * own pickup rate (estimate revision n+1, reason DRIVER_ASSIGNED). Runs once; safe to call again.
   * If routing is unavailable the lock is retried when the driver arrives.
   */
  async lockPickupAllowance(tripId: string, origin?: { lat?: number | string | null; lng?: number | string | null } | null) {
    const before = await Repo.findTrip(tripId);
    if (!isTimeBased(before) || before!.pickup_allowance_locked_at) return before;

    const oLat = Number(origin?.lat ?? before!.pickup_origin_lat);
    const oLng = Number(origin?.lng ?? before!.pickup_origin_lng);
    const hasOrigin = Number.isFinite(oLat) && Number.isFinite(oLng) && !(oLat === 0 && oLng === 0);
    const pLat = Number(before!.pickup_lat);
    const pLng = Number(before!.pickup_lng);

    const leg = hasOrigin && Number.isFinite(pLat) && Number.isFinite(pLng) ? await routeLeg({ lat: oLat, lng: oLng }, { lat: pLat, lng: pLng }) : null;

    const trip = await Repo.withLockedTrip(tripId, async (tx, t) => {
      if (t.pickup_allowance_locked_at) return t;
      const startFields: Record<string, unknown> = {
        ...(t.pickup_started_at ? {} : { pickup_started_at: await Repo.dbNow(tx) }),
        ...(hasOrigin && t.pickup_origin_lat == null ? { pickup_origin_lat: oLat, pickup_origin_lng: oLng } : {}),
      };
      if (!leg) {
        logger.warn(`⚠️ Pickup allowance for trip ${tripId} not locked yet (no route); will retry on arrival`);
        return Object.keys(startFields).length ? Repo.setTrip(tx, tripId, startFields) : t;
      }

      const est = await Repo.latestEstimate(tripId, tx);
      const rates = ratesOf(est);
      const taxes = taxPercentages(est);
      const pickupFare = Math.round((leg.duration_s * rates.pickup_rate_paise_per_min) / 60);
      const rideFare = Number(t.estimated_ride_fare_paise ?? est?.snapshot?.breakdown?.ride_fare_paise ?? 0);
      const subtotal = pickupFare + rideFare;
      const tax = taxes.reduce((s, p) => s + Math.round((subtotal * p) / 100), 0);
      const revision = Number(t.estimate_revision ?? est?.revision ?? 1) + 1;

      await Repo.insertEstimateRevision(tx, {
        trip_id: tripId,
        revision,
        reason: 'DRIVER_ASSIGNED',
        pricing_config_id: t.pricing_config_id!,
        pricing_version: t.pricing_version!,
        pickup_fare_paise: pickupFare,
        ride_fare_paise: rideFare,
        total_fare_paise: subtotal,
        tax_paise: tax,
        snapshot: {
          ...est?.snapshot,
          pickup: { included: true, distance_m: leg.distance_m, duration_s: leg.duration_s, source: leg.source },
          breakdown: { pickup_fare_paise: pickupFare, ride_fare_paise: rideFare, day_halt_fare_paise: 0, total_fare_paise: subtotal },
          total_with_tax_paise: subtotal + tax,
          revised_at: new Date().toISOString(),
          revision_reason: 'DRIVER_ASSIGNED',
        },
        actor_type: 'system',
        actor_id: t.driver_id ?? null,
      });

      const discount = Math.min(Math.round(Number(t.discount ?? 0) * 100), subtotal + tax);
      const tip = Math.round(Number(t.driver_allowance ?? 0) * 100);
      return Repo.setTrip(tx, tripId, {
        ...startFields,
        estimated_pickup_seconds: leg.duration_s,
        estimated_pickup_fare_paise: pickupFare,
        estimated_total_fare_paise: subtotal,
        estimated_tax_paise: tax,
        estimate_revision: revision,
        pickup_allowance_locked_at: await Repo.dbNow(tx),
        base_fare: rupees(subtotal + tax),
        total_fare: rupees(subtotal + tax - discount + tip),
      });
    });

    if (trip?.pickup_allowance_locked_at && !before!.pickup_allowance_locked_at) {
      log(trip, TripEventType.FareUpdated, 'Estimated pickup allowance locked', {
        reason: 'DRIVER_ASSIGNED',
        estimated_pickup_seconds: trip.estimated_pickup_seconds,
        estimated_pickup_fare_paise: trip.estimated_pickup_fare_paise,
        estimate_revision: trip.estimate_revision,
      }, before, ActorType.System);
      emit(trip, TripSocketEvent.RIDE_FARE_UPDATED, await this.view(tripId));
    }
    return trip;
  },

  /** Driver confirmed arrival: stop the pickup timer once (reporting only) and retry a missed pickup lock. */
  async markArrived(tripId: string) {
    const trip = await Repo.findTrip(tripId);
    if (!isTimeBased(trip)) return;
    if (!trip!.arrived_at) {
      await Repo.withLockedTrip(tripId, async (tx, t) => (t.arrived_at ? t : Repo.setTrip(tx, tripId, { arrived_at: await Repo.dbNow(tx) })));
    }
    if (!trip!.pickup_allowance_locked_at) await this.lockPickupAllowance(tripId);
  },

  /**
   * Start a day halt: pauses the ride timer and adds the trip's locked fixed amount once.
   * Idempotent: a halt already open (or the same idempotency key) returns the existing halt.
   */
  async startHalt(tripId: string, actor?: Actor, idempotencyKey?: string | null) {
    let created = false;
    const prev = await Repo.findTrip(tripId);
    const result = await Repo.withLockedTrip(tripId, async (tx, trip) => {
      if (!isTimeBased(trip)) throw fail(400, 'Not a time-based trip');
      assertDriver(trip, actor);
      if (trip.fare_finalized_at) throw fail(409, 'The fare for this ride is already final', 'FARE_FINALIZED');

      const halts = await Repo.halts(tripId, tx);
      const open = halts.find((h) => h.status === 'ACTIVE');
      if (open) return { trip, halt: open };
      if (idempotencyKey) {
        const same = halts.find((h) => h.idempotency_key === idempotencyKey);
        if (same) return { trip, halt: same };
      }
      if (!RUNNING_STATUSES.includes(trip.trip_status)) {
        throw fail(409, `A day halt can only start during a ride (current status: ${trip.trip_status})`, 'INVALID_TRIP_STATUS');
      }

      const rates = ratesOf(await Repo.latestEstimate(tripId, tx));
      const amount = rates.day_halt_enabled ? rates.day_halt_amount_paise : 0;
      const halt = await Repo.insertHalt(tx, {
        trip_id: tripId,
        pricing_config_id: trip.pricing_config_id!,
        amount,
        previous_status: trip.trip_status,
        driver_id: trip.driver_id ?? null,
        key: idempotencyKey ?? null,
      });
      const total = Number(trip.total_day_halt_paise ?? 0) + amount;
      const updated = await Repo.setTrip(tx, tripId, {
        trip_status: TripStatus.DAY_HALT,
        day_halt_started_at: halt.started_at,
        day_halt_count: Number(trip.day_halt_count ?? 0) + 1,
        total_day_halt_paise: total,
        day_halt_charges: rupees(total),
      });
      created = true;
      return { trip: updated, halt };
    });

    if (created) {
      log(result.trip, TripEventType.TripDayHalt, 'Day halt started', {
        halt_id: result.halt.id,
        fixed_amount_paise: result.halt.fixed_amount_paise,
        previous_status: result.halt.previous_status,
      }, prev);
      emit(result.trip, TripSocketEvent.DAY_HALT_STARTED, await this.view(tripId));
    }
    return result;
  },

  /** Resume after a day halt: closes the open halt and returns the trip to the status it had before. Idempotent. */
  async resumeHalt(tripId: string, actor?: Actor) {
    let resumed = false;
    const prev = await Repo.findTrip(tripId);
    const result = await Repo.withLockedTrip(tripId, async (tx, trip) => {
      if (!isTimeBased(trip)) throw fail(400, 'Not a time-based trip');
      assertDriver(trip, actor);
      const open = (await Repo.halts(tripId, tx)).find((h) => h.status === 'ACTIVE');
      if (!open) {
        if (trip.trip_status === TripStatus.DAY_HALT) throw fail(409, 'Trip is halted but has no open halt record');
        return { trip, halt: null as DayHaltRow | null }; // already resumed
      }
      const halt = await Repo.closeHalt(tx, open.id);
      const back = open.previous_status && RUNNING_STATUSES.includes(open.previous_status) ? open.previous_status : TripStatus.LIVE;
      const updated = await Repo.setTrip(tx, tripId, { trip_status: back });
      resumed = true;
      return { trip: updated, halt };
    });

    if (resumed && result.halt) {
      log(result.trip, TripEventType.StatusChanged, 'Day halt resumed', {
        halt_id: result.halt.id,
        halt_duration_seconds: result.halt.duration_seconds,
        resumed_status: result.trip.trip_status,
      }, prev);
      emit(result.trip, TripSocketEvent.DAY_HALT_RESUMED, await this.view(tripId));
    }
    return result;
  },

  /**
   * Final fare, calculated once from server timestamps and locked:
   *   locked estimated pickup allowance + exact active ride time + fixed charge per approved halt (+ tax − discount).
   * Rejected while a halt is open. Calling it again returns the locked fare unchanged.
   */
  async finalize(tripId: string) {
    let finalizedNow = false;
    const prev = await Repo.findTrip(tripId);
    const trip = await Repo.withLockedTrip(tripId, async (tx, t) => {
      if (!isTimeBased(t)) throw fail(400, 'Not a time-based trip');
      if (t.fare_finalized_at) return t;
      if (t.trip_status === TripStatus.DAY_HALT) {
        throw fail(409, 'Resume the ride before completing it (a day halt is still active)', 'DAY_HALT_ACTIVE');
      }
      if (!RUNNING_STATUSES.includes(t.trip_status) || !t.started_at) {
        throw fail(409, `Only a ride in progress can be completed (current status: ${t.trip_status})`, 'INVALID_TRIP_STATUS');
      }

      const halts = await Repo.halts(tripId, tx);
      if (halts.some((h) => h.status === 'ACTIVE')) {
        throw fail(409, 'Resume the ride before completing it (a day halt is still active)', 'DAY_HALT_ACTIVE');
      }
      const est = await Repo.latestEstimate(tripId, tx);
      const rates = ratesOf(est);
      const now = await Repo.dbNow(tx);

      const rideSeconds = activeSeconds(t.started_at, now, halts);
      const waitEnd = t.return_started_at && new Date(t.return_started_at) > new Date(t.wait_started_at ?? 0) ? t.return_started_at : now;
      const waitingSeconds = t.wait_started_at ? Math.min(rideSeconds, activeSeconds(t.wait_started_at, waitEnd as Date, halts)) : 0;

      const fare = calculateFinalFare(
        {
          pickup_fare_paise: Number(t.estimated_pickup_fare_paise ?? 0),
          ride_seconds: rideSeconds,
          halt_amounts_paise: chargedHalts(halts).map((h) => Number(h.fixed_amount_paise)),
          tax_percentages: taxPercentages(est),
          discount_paise: Math.round(Number(t.discount ?? 0) * 100),
          tip_paise: Math.round(Number(t.driver_allowance ?? 0) * 100),
        },
        rates
      );
      finalizedNow = true;
      return Repo.setTrip(tx, tripId, {
        ended_at: now,
        actual_pickup_seconds: t.pickup_started_at && t.arrived_at ? secondsBetween(t.pickup_started_at, t.arrived_at) : null,
        actual_ride_seconds: rideSeconds,
        waiting_seconds: waitingSeconds,
        trip_duration_minutes: Math.round(rideSeconds / 60),
        final_pickup_fare_paise: fare.pickup_fare_paise,
        final_ride_fare_paise: fare.ride_fare_paise,
        final_day_halt_fare_paise: fare.day_halt_fare_paise,
        final_tax_paise: fare.tax_paise,
        final_total_fare_paise: fare.total_fare_paise,
        fare_finalized_at: now,
        // Legacy columns the apps, invoices, earnings and wallet already read
        base_fare: rupees(fare.total_fare_paise),
        waiting_charges: 0,
        day_halt_charges: rupees(fare.day_halt_fare_paise),
        total_fare: rupees(fare.payable_paise),
      });
    });

    if (finalizedNow) {
      log(trip, TripEventType.FareUpdated, 'Final fare calculated', {
        final_total_fare_paise: trip.final_total_fare_paise,
        actual_ride_seconds: trip.actual_ride_seconds,
        day_halt_count: trip.day_halt_count,
        pricing_version: trip.pricing_version,
      }, prev, ActorType.System);
      emit(trip, TripSocketEvent.RIDE_FARE_FINALIZED, await this.view(tripId));
    }
    return trip;
  },

  /**
   * Fare as both apps should show it: the running fare from server timestamps while the ride is on
   * (apps may animate a local timer between updates), or the locked final fare afterwards.
   */
  async view(tripId: string, actor?: Actor) {
    const trip = await Repo.findTrip(tripId);
    if (!trip) throw fail(404, 'Trip not found');
    if (actor?.id) {
      const own =
        (actor.role === 'driver' && String(trip.driver_id) === String(actor.id)) ||
        (actor.role === 'customer' && String(trip.user_id) === String(actor.id));
      if (!own) throw fail(403, 'Not your trip');
    }
    if (!isTimeBased(trip)) {
      return { pricing_model: 'legacy', trip_id: trip.trip_id, total_fare: Number(trip.total_fare ?? 0), status: trip.trip_status };
    }

    const [halts, estimates] = await Promise.all([Repo.halts(tripId), Repo.estimates(tripId)]);
    const latest = estimates[estimates.length - 1] ?? null;
    const original = estimates[0] ?? null;
    const rates = ratesOf(latest);
    const serverTime = new Date();
    const final = !!trip.fare_finalized_at;
    const openHalt = halts.find((h) => h.status === 'ACTIVE') ?? null;

    const rideSeconds = final ? Number(trip.actual_ride_seconds ?? 0) : activeSeconds(trip.started_at, serverTime, halts);
    const current = final
      ? {
          pickup_fare_paise: Number(trip.final_pickup_fare_paise ?? 0),
          ride_fare_paise: Number(trip.final_ride_fare_paise ?? 0),
          day_halt_fare_paise: Number(trip.final_day_halt_fare_paise ?? 0),
          tax_paise: Number(trip.final_tax_paise ?? 0),
          total_fare_paise: Number(trip.final_total_fare_paise ?? 0),
        }
      : (() => {
          const f = calculateFinalFare(
            {
              pickup_fare_paise: Number(trip.estimated_pickup_fare_paise ?? 0),
              ride_seconds: rideSeconds,
              halt_amounts_paise: chargedHalts(halts).map((h) => Number(h.fixed_amount_paise)),
              tax_percentages: taxPercentages(latest),
              discount_paise: 0,
            },
            rates
          );
          return {
            pickup_fare_paise: f.pickup_fare_paise,
            ride_fare_paise: f.ride_fare_paise,
            day_halt_fare_paise: f.day_halt_fare_paise,
            tax_paise: f.tax_paise,
            total_fare_paise: f.total_fare_paise,
          };
        })();
    const discount = Math.min(Math.round(Number(trip.discount ?? 0) * 100), current.total_fare_paise);
    const tip = Math.round(Number(trip.driver_allowance ?? 0) * 100);

    return {
      pricing_model: 'time_based',
      trip_id: trip.trip_id,
      status: trip.trip_status,
      pricing_version: trip.pricing_version,
      currency: latest?.snapshot?.currency ?? 'INR',
      rates: { ...rates, per_minute_rate_paise: rates.hourly_rate_paise / 60 },
      is_final: final,
      finalized_at: trip.fare_finalized_at ?? null,
      server_time: serverTime.toISOString(),
      estimate: {
        original_total_paise: original ? Number(original.snapshot?.total_with_tax_paise ?? 0) : null,
        current_total_paise: latest ? Number(latest.snapshot?.total_with_tax_paise ?? 0) : null,
        revision: latest?.revision ?? null,
        estimated_ride_seconds: trip.estimated_ride_seconds,
        estimated_pickup_seconds: trip.estimated_pickup_seconds,
        pickup_allowance_locked: !!trip.pickup_allowance_locked_at,
        note: latest?.snapshot?.note ?? null,
      },
      timers: {
        pickup_started_at: trip.pickup_started_at ?? null,
        arrived_at: trip.arrived_at ?? null,
        ride_started_at: trip.started_at ?? null,
        ride_ended_at: final ? (trip.ended_at ?? null) : null,
        active_ride_seconds: rideSeconds,
        waiting_seconds: final ? Number(trip.waiting_seconds ?? 0) : null,
        actual_pickup_seconds: trip.actual_pickup_seconds ?? null,
        timer_running: !final && !openHalt && !!trip.started_at && RUNNING_STATUSES.includes(trip.trip_status),
      },
      day_halts: {
        active: openHalt ? { id: openHalt.id, started_at: openHalt.started_at, fixed_amount_paise: openHalt.fixed_amount_paise } : null,
        count: halts.length,
        list: halts.map((h) => ({
          id: h.id,
          started_at: h.started_at,
          resumed_at: h.resumed_at,
          duration_seconds: h.duration_seconds ?? secondsBetween(h.started_at, serverTime),
          fixed_amount_paise: h.fixed_amount_paise,
          charged: h.approval_status === 'APPROVED' && h.charge_status === 'CHARGEABLE',
        })),
      },
      fare: { ...current, discount_paise: discount, tip_paise: tip, payable_paise: current.total_fare_paise - discount + tip },
      ride_fare_per_minute_paise: rideFarePaise(60, rates.hourly_rate_paise),
    };
  },

  /**
   * Generic update endpoints (PATCH /trips/update/:id, POST /trips/status/:id) must not change a
   * time-based trip's fare or skip its pricing steps. Returns the update with server-owned values.
   *  - A customer tip before a driver accepts (driver_allowance raised) is allowed; the server
   *    recomputes total_fare from it.
   *  - Any other fare change is refused: adjustments need an authorised admin flow with an audit record.
   */
  sanitizeGenericUpdate<T extends Record<string, any>>(trip: Trip | null, data: T): T {
    if (!isTimeBased(trip)) return data;
    const t = trip!;
    const out: Record<string, any> = { ...data };

    if (out.driver_allowance !== undefined) {
      const beforeAccept = [TripStatus.REQUESTED, TripStatus.ASSIGNED].includes(t.trip_status as TripStatus);
      const current = Number(t.driver_allowance ?? 0);
      const next = Number(out.driver_allowance);
      if (!beforeAccept || !Number.isFinite(next) || next < current) {
        throw fail(409, 'A tip can only be added (not reduced) before a driver accepts', 'FARE_LOCKED');
      }
      const base = Number(t.base_fare ?? 0);
      const discount = Number(t.discount ?? 0);
      out.driver_allowance = Math.round(next * 100) / 100;
      out.total_fare = rupees(Math.round((base - Math.min(discount, base) + out.driver_allowance) * 100));
    } else if (out.total_fare !== undefined) {
      throw fail(409, 'Fare is calculated by the server for this trip; total_fare cannot be set', 'FARE_LOCKED');
    }

    const fareFields = Object.keys(out).filter(
      (k) => LOCKED_FIELDS.includes(k) && k !== 'driver_allowance' && k !== 'total_fare' && out[k] !== undefined
    );
    if (fareFields.length) {
      throw fail(409, `Fare is calculated by the server for this trip; cannot set ${fareFields.join(', ')}`, 'FARE_LOCKED');
    }

    const nextStatus = out.trip_status as string | undefined;
    if (nextStatus && nextStatus !== t.trip_status) {
      if (nextStatus === TripStatus.DAY_HALT || t.trip_status === TripStatus.DAY_HALT) {
        throw fail(409, 'Use the day-halt / resume actions for this trip', 'USE_DAY_HALT_ACTIONS');
      }
      if (nextStatus === TripStatus.COMPLETED) {
        throw fail(409, 'Use the complete action so the final fare is calculated', 'USE_COMPLETE_ACTION');
      }
    }
    return out as T;
  },
};
