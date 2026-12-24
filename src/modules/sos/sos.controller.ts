import { Request, Response, NextFunction } from 'express';
import { SosService } from './sos.service';
import { SosRepository } from './sos.repository';
import { successResponse, errorResponse } from '../../shared/errorHandler';
import { DriverRepository } from '../drivers/driver.repository';
import { SOS_ACTIONS, SOS_NOTE_MAX, SOS_REASONS } from './sos.constants';

/** Requests from the Admin Backend come with the internal API key (checked by isAuthenticatedOrService). */
const isServiceRequest = (req: Request) => !!req.headers['x-api-key'];
const adminIdOf = (req: Request): string | null => ((req as any).adminId ? String((req as any).adminId) : null);

export class SosController {
  static async triggerSos(req: Request, res: Response, next: NextFunction) {
    try {
      const { trip_id, user_type } = req.body;
      const user_id = (req as any).user.id; // From auth middleware
      const type = user_type || 'driver'; // Default to driver for backward compatibility

      const sosEvent = await SosService.triggerSos(user_id, type, trip_id);
      return successResponse(res, 201, 'SOS Alert triggered successfully', sosEvent);
    } catch (err) {
      next(err);
    }
  }

  static async getActiveSos(req: Request, res: Response, next: NextFunction) {
    try {
      const activeSos = await SosService.getActiveSosWithDetails();
      return successResponse(res, 200, 'Active SOS Alerts retrieved', activeSos);
    } catch (err) {
      next(err);
    }
  }

  static async updateLocation(req: Request, res: Response, next: NextFunction) {
    try {
      const { sos_id, latitude, longitude } = req.body;
      if (!sos_id || !latitude || !longitude) {
        return errorResponse(res, 400, 'sos_id, latitude, and longitude are required');
      }

      await SosService.updateLocation(sos_id, latitude, longitude);
      return successResponse(res, 200, 'SOS location updated');
    } catch (err) {
      next(err);
    }
  }

  /**
   * Resolve an SOS.
   * - From the Admin Backend (service auth): reason + resolution_notes are required,
   *   actions_taken is optional. The admin comes from the x-admin-id header.
   * - From the app: the driver/rider can cancel their own SOS.
   */
  static async resolveSos(req: Request, res: Response, next: NextFunction) {
    try {
      const { sos_id, reason, actions_taken, resolution_notes } = req.body || {};
      if (!sos_id) {
        return errorResponse(res, 400, 'sos_id is required');
      }

      if (isServiceRequest(req)) {
        if (!reason || !(SOS_REASONS as readonly string[]).includes(reason)) {
          return errorResponse(res, 400, `reason is required and must be one of: ${SOS_REASONS.join(', ')}`);
        }
        if (actions_taken !== undefined && (!Array.isArray(actions_taken) || actions_taken.some((a: unknown) => !(SOS_ACTIONS as readonly string[]).includes(String(a))))) {
          return errorResponse(res, 400, `actions_taken must be a list of: ${SOS_ACTIONS.join(', ')}`);
        }
        const notes = typeof resolution_notes === 'string' ? resolution_notes.trim() : '';
        if (notes.length < 3 || notes.length > SOS_NOTE_MAX) {
          return errorResponse(res, 400, `resolution_notes is required (3–${SOS_NOTE_MAX} characters)`);
        }
        await SosService.resolveSos(
          sos_id,
          { type: 'admin', id: adminIdOf(req) },
          { reason, actions_taken: actions_taken ? Array.from(new Set(actions_taken.map(String))) : [], resolution_notes: notes }
        );
      } else {
        await SosService.resolveSos(sos_id, { type: 'driver', id: (req as any).user?.id ?? null });
      }
      return successResponse(res, 200, 'SOS Alert resolved');
    } catch (err) {
      next(err);
    }
  }

  /** Admin takes an SOS ("I'm handling this"). Body: { sos_id, take_over? } */
  static async acknowledgeSos(req: Request, res: Response, next: NextFunction) {
    try {
      const adminId = adminIdOf(req);
      if (!isServiceRequest(req) || !adminId) return errorResponse(res, 403, 'Only admins can take an SOS');
      const { sos_id, take_over } = req.body || {};
      if (!sos_id) return errorResponse(res, 400, 'sos_id is required');
      const handling = await SosService.acknowledgeSos(sos_id, adminId, take_over === true);
      return successResponse(res, 200, 'You are now handling this SOS', handling);
    } catch (err) {
      next(err);
    }
  }

  /** Admin adds a progress note. Body: { sos_id, note } */
  static async addNote(req: Request, res: Response, next: NextFunction) {
    try {
      const adminId = adminIdOf(req);
      if (!isServiceRequest(req) || !adminId) return errorResponse(res, 403, 'Only admins can add SOS notes');
      const { sos_id } = req.body || {};
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
      if (!sos_id) return errorResponse(res, 400, 'sos_id is required');
      if (!note || note.length > SOS_NOTE_MAX) return errorResponse(res, 400, `note is required (1–${SOS_NOTE_MAX} characters)`);
      const handling = await SosService.addNote(sos_id, adminId, note);
      return successResponse(res, 201, 'Note added', handling);
    } catch (err) {
      next(err);
    }
  }

  /** Timeline for one SOS (admins only). */
  static async getLogs(req: Request, res: Response, next: NextFunction) {
    try {
      if (!isServiceRequest(req)) return errorResponse(res, 403, 'Only admins can view SOS activity');
      const logs = await SosService.getLogs(req.params.id);
      return successResponse(res, 200, 'SOS activity retrieved', logs);
    } catch (err) {
      next(err);
    }
  }

  static async getTrustedContacts(req: Request, res: Response, next: NextFunction) {
    try {
      const user_id = (req as any).user.id;
      const user_type = (req.query.user_type as string) || 'driver';
      const contacts = await SosRepository.getTrustedContacts(
        user_id,
        user_type as 'driver' | 'customer'
      );
      return successResponse(res, 200, 'Trusted contacts retrieved', contacts);
    } catch (err) {
      next(err);
    }
  }

  static async addTrustedContact(req: Request, res: Response, next: NextFunction) {
    try {
      const { name, phone, relationship, user_type } = req.body;
      const user_id = (req as any).user.id;
      const type = user_type || 'driver'; // Default to driver for backward compatibility

      if (!name || !phone) {
        return errorResponse(res, 400, 'Name and phone are required');
      }

      const contact = await SosRepository.addTrustedContact(
        user_id,
        type,
        name,
        phone,
        relationship
      );

      if (type === 'driver') {
        const contacts = await SosRepository.getTrustedContacts(user_id, type);
        if (contacts.length > 0) {
          const mappedContacts = contacts.map(c => ({
            name: c.name,
            number: c.phone,
            relation_type: c.relationship || 'Emergency'
          }));
          await DriverRepository.update(user_id, {
            trusted_contact: mappedContacts
          });
        }
      }

      return successResponse(res, 201, 'Trusted contact added', contact);
    } catch (err) {
      next(err);
    }
  }

  static async removeTrustedContact(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const user_id = (req as any).user.id;

      await SosRepository.removeTrustedContact(id, user_id);

      try {
        const contacts = await SosRepository.getTrustedContacts(user_id, 'driver');
        if (contacts.length > 0) {
          const mappedContacts = contacts.map(c => ({
            name: c.name,
            number: c.phone,
            relation_type: c.relationship || 'Emergency'
          }));
          await DriverRepository.update(user_id, {
            trusted_contact: mappedContacts
          });
        } else {
          await DriverRepository.update(user_id, {
            trusted_contact: null
          });
        }
      } catch (e) {
        // Ignore if user is not a driver or update fails
      }

      return successResponse(res, 200, 'Trusted contact removed');
    } catch (err) {
      next(err);
    }
  }

  static async getSosHistory(req: Request, res: Response, next: NextFunction) {
    try {
      const { status, user_type, from_date, to_date, page = '1', limit = '20' } = req.query;
      const filters = {
        status: status as string,
        user_type: user_type as string,
        from_date: from_date as string,
        to_date: to_date as string,
      };
      const result = await SosService.getSosHistory(filters, parseInt(page as string), parseInt(limit as string));
      return successResponse(res, 200, 'SOS history retrieved', result);
    } catch (err) {
      next(err);
    }
  }
}
