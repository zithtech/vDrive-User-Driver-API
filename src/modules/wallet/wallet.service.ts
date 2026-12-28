import walletRepository from './wallet.repository';
import { WalletAutoReloadSettings } from './wallet.model';
import { UserRepository } from '../users/user.repository';
import { logger } from '../../shared/logger';
import { UserNotifications } from '../notifications/user.notification';

export const WalletService = {
  async getSettings(userId: string): Promise<WalletAutoReloadSettings | null> {
    return await walletRepository.getSettings(userId);
  },

  async updateSettings(
    userId: string,
    settings: Partial<WalletAutoReloadSettings>
  ): Promise<WalletAutoReloadSettings> {
    return await walletRepository.upsertSettings(userId, settings);
  },

  async checkAndTriggerAutoReload(userId: string, currentBalance: number): Promise<void> {
    try {
      const settings = await walletRepository.getSettings(userId);
      if (!settings) {
        return;
      }

      if (currentBalance >= settings.threshold_amount) {
        return;
      }

      const fcmToken = await UserRepository.getFcmTokenById(userId);

      // Trigger low balance notification
      if (settings.push_notification && fcmToken) {
        // Send low balance alert
        UserNotifications.walletLowBalance(fcmToken, currentBalance).catch((e) =>
          logger.error('FCM Error: ' + e)
        );
      }

      if (!settings.enabled) {
        return;
      }

      // Auto-reload is switched off until a real saved-payment-method charge exists.
      // The previous mock "charge" credited the wallet without collecting any money.
      logger.warn(
        `Auto-reload skipped for user ${userId}: saved-payment-method charging is not implemented`
      );
    } catch (error) {
      logger.error(`Error in checkAndTriggerAutoReload for user ${userId}: ${error}`);
    }
  },

  async chargeSavedPaymentMethod(
    userId: string,
    paymentMethodId: string | undefined,
    amount: number
  ): Promise<boolean> {
    // Not implemented. Never report success without a verified gateway charge.
    logger.error(
      `chargeSavedPaymentMethod called for user ${userId} (method ${paymentMethodId}, amount ${amount}) but is not implemented`
    );
    return false;
  },
};
