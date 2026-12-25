import { Router } from 'express';
import { WalletController } from './wallet.controller';
import { requireSelf } from '../../shared/requireSelf';

const router = Router();

// Mounted after isAuthenticated (routes/index.ts). A customer can only read or change
// their own auto-reload settings.
const ownSettings = requireSelf('userId', 'customer');
router.get('/settings/:userId', ownSettings, WalletController.getSettings);
router.put('/settings/:userId', ownSettings, WalletController.updateSettings);

export default router;
