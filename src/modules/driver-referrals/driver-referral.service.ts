// src/modules/driver-referrals/driver-referral.service.ts
// Driver referral business logic — reward processing, coupon issuance

import { DriverReferralRepository } from './driver-referral.repository';
import { DriverRepository } from '../drivers/driver.repository';
import { PromoService } from '../promos/promo.service';
import { NotificationService } from '../notifications/notification.service';
import { RideWalletRepository } from '../ride-wallet/ride-wallet.repository';
import { emitToRoom } from '../../sockets/socket';
import { logger } from '../../shared/logger';
import { getClient } from '../../shared/database';

export const DriverReferralService = {
  async processReferralReward(driverId: string) {
    const client = await getClient();

    try {
      await client.query('BEGIN');

      // 1. Check & lock referral row so concurrent completions never double-award
      const referral = await DriverReferralRepository.findByRefereeId(
        driverId,
        'DRIVER',
        client,
        true
      );
      if (!referral || referral.status === 'COMPLETED') {
        await client.query('ROLLBACK');
        return;
      }

      // 2. Double check first ride completion
      const rideCount = await client.query(
        "SELECT COUNT(*) FROM trips WHERE driver_id = $1 AND trip_status = 'COMPLETED'",
        [driverId]
      );

      const count = parseInt(rideCount.rows[0].count);
      if (count !== 1) {
        await client.query('ROLLBACK');
        return;
      }

      // 3. Mark referral as COMPLETED
      await DriverReferralRepository.updateStatus(referral.id, 'COMPLETED', client);

      // 4. Issue Rewards
      const config = await DriverReferralRepository.getActiveConfig('DRIVER');

      if (!config) {
        logger.info(`No active referral config for DRIVER, skipping rewards for driver ${driverId}`);
        await client.query('COMMIT');
        return;
      }

      const REFEREE_REWARD = !isNaN(parseFloat(config.referee_reward)) ? parseFloat(config.referee_reward) : 0;
      const REFERRER_REWARD = !isNaN(parseFloat(config.referrer_reward)) ? parseFloat(config.referrer_reward) : 0;

      const REFEREE_REWARD_TYPE = (config.referee_reward_type || 'AMOUNT').toUpperCase();
      const REFERRER_REWARD_TYPE = (config.referrer_reward_type || 'AMOUNT').toUpperCase();

      const referrer = await DriverRepository.findById(referral.referrer_id);
      const referee = await DriverRepository.findById(driverId);

      if (referrer && REFERRER_REWARD > 0) {
        if (REFERRER_REWARD_TYPE === 'PERCENTAGE') {
          await this.issueReferralCoupon(
            referrer.driverId as string,
            REFERRER_REWARD,
            'REFERRER',
            `Reward for referring ${referee?.full_name || 'a new driver'}`,
            'percentage',
            client
          );
        } else {
          await this.issueWalletReward(
            referrer.driverId as string,
            REFERRER_REWARD,
            'REFERRER',
            referral.id,
            `Reward for referring ${referee?.full_name || 'a new driver'}`,
            client
          );
        }
      }

      if (referee && REFEREE_REWARD > 0) {
        if (REFEREE_REWARD_TYPE === 'PERCENTAGE') {
          await this.issueReferralCoupon(
            referee.driverId as string,
            REFEREE_REWARD,
            'REFEREE',
            `Welcome reward for joining via referral`,
            'percentage',
            client
          );
        } else {
          await this.issueWalletReward(
            referee.driverId as string,
            REFEREE_REWARD,
            'REFEREE',
            referral.id,
            `Welcome reward for joining via referral`,
            client
          );
        }
      }

      await client.query('COMMIT');
      logger.info(
        `Referral rewards issued for driver ${driverId} (Referred by ${referral.referrer_id})`
      );
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error('Error in processReferralReward:', error);
    } finally {
      client.release();
    }
  },

  async issueWalletReward(
    driverId: string,
    amount: number,
    type: 'REFERRER' | 'REFEREE',
    referralId: string,
    description: string,
    client?: any
  ) {
    try {
      // Credit dedicated 10x Ride-Value Wallet (1x bonus ride value, never old cash driver_wallets)
      const creditRes = await RideWalletRepository.creditReferralReward({
        driverId,
        amount,
        referralId,
        rewardRole: type,
        description: `Referral reward: ${description}`,
        client,
      });

      if (!creditRes.alreadyCredited) {
        try {
          const payload = {
            available_balance: creditRes.wallet.available_balance,
            total_credited: creditRes.wallet.total_credited,
            total_deducted: creditRes.wallet.total_deducted,
            transaction_reference: creditRes.transaction?.transaction_reference || null,
          };
          emitToRoom(`driver_${driverId}`, 'WALLET_CREDITED', payload);
          emitToRoom(`driver_${driverId}`, 'WALLET_UPDATED', payload);
        } catch {
          // Socket server may not be running in tests
        }

        const title = '🎁 Referral Ride Bonus Credited!';
        const body = `Congratulations! ₹${amount} bonus ride value has been added to your Ride Wallet for: ${description}.`;

        await NotificationService.sendNotificationToDriver(driverId, title, body, {
          type: 'WALLET_TRANSACTION',
          source: 'REFERRAL_REWARD',
          amount: amount.toString(),
        }).catch((err) => logger.error(`Failed to send referral notification to ${driverId}:`, err));
      }

      return true;
    } catch (error) {
      logger.error(`Error issuing referral ride wallet reward to ${driverId}:`, error);
      throw error;
    }
  },

  async issueReferralCoupon(
    driverId: string,
    amount: number,
    type: string,
    description: string,
    discountType: 'percentage' | 'fixed' = 'fixed',
    client?: any
  ) {
    // 1. Generate unique promo code
    const code = `REWARD-${type}-${driverId.substring(0, 5).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;

    const promoData = {
      code,
      description: `Referral Reward - ${type}: ${description}`,
      discount_type: discountType,
      discount_value: amount,
      target_type: 'specific_driver',
      target_driver_id: driverId,
      min_rides_required: 0,
      max_uses: 1,
      max_uses_per_driver: 1,
      start_date: new Date(Date.now() - 10 * 60 * 1000), // 10 minutes ago to handle clock drift
      expiry_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days expiry
      is_active: true,
      promo_type: 'REFERRAL_REWARD',
    };

    const promo = await PromoService.createPromo(promoData, client);

    // 2. Send Push Notification
    const title = '🎁 Referral Bonus Coupon Received!';
    const amountStr = discountType === 'percentage' ? `${amount}%` : `₹${amount}`;
    const body = `Congratulations! You've earned a ${amountStr} bonus Ride Value promo coupon (${code}) for: ${description}. Apply it on your next Ride Wallet recharge!`;

    await NotificationService.sendNotificationToDriver(driverId, title, body, {
      type: 'REFERRAL_COUPON',
      code: code,
      amount: amount.toString(),
    }).catch((err) => logger.error(`Failed to send referral notification to ${driverId}:`, err));

    return promo;
  },
};
