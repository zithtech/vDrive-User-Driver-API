import { Router } from 'express';
import { UserController } from './user.controller';
import { UserValidation } from './user.validator';
import { validateBody, validateParams, validateQuery } from '../../utilities/helper';
import driverDocumentsRoutes from '../drivers/driver-documents.routes';
import { adminOnly, requireSelf, requireSelfOrAdmin } from '../../shared/requireSelf';

const router = Router();

// Every app user (rider or driver) can log in here, so each route says who may use it:
// the account's owner (or an admin), or admins only.
const ownAccount = requireSelfOrAdmin('id', 'customer');
const ownDocuments = requireSelfOrAdmin('userid', 'customer');

router.get('/', adminOnly, UserController.getUsers);

// Before '/:id', which would otherwise take "search" as an id.
router.get('/search', adminOnly, validateQuery(UserValidation.searchValidation), UserController.searchUsers);

router.get('/:id', validateParams(UserValidation.idValidation), ownAccount, UserController.getUserById);

router.post(
  '/add-user',
  adminOnly,
  validateBody(UserValidation.createUserValidation),
  UserController.createUser
);

router.patch(
  '/update/:id',
  validateParams(UserValidation.idValidation),
  ownAccount,
  validateBody(UserValidation.updateUserValidation),
  UserController.updateUser
);

router.patch(
  '/add-emergency-contacts',
  validateParams(UserValidation.idValidation),
  validateBody(UserValidation.updateUserValidation),
  UserController.updateUser
);

router.delete('/:id', validateParams(UserValidation.idValidation), ownAccount, UserController.deleteUser);

router.patch('/block/:id', adminOnly, validateParams(UserValidation.idValidation), UserController.blockUser);

router.patch(
  '/unblock/:id',
  adminOnly,
  validateParams(UserValidation.idValidation),
  UserController.unblockUser
);

router.patch(
  '/disable/:id',
  adminOnly,
  validateParams(UserValidation.idValidation),
  UserController.disableUser
);

router.patch('/enable/:id', adminOnly, validateParams(UserValidation.idValidation), UserController.enableUser);

router.patch(
  '/suspend/:id',
  adminOnly,
  validateParams(UserValidation.idValidation),
  UserController.suspendUser
);

router.patch(
  '/unsuspend/:id',
  adminOnly,
  validateParams(UserValidation.idValidation),
  UserController.unsuspendUser
);


// user documents routes
router.post('/documents/:userid/upload-url', ownDocuments, UserController.getUploadUrl);

//fcm-token-update
router.post('/update-fcm-token', UserController.updateToken);

router.delete('/documents/:userid/delete', ownDocuments, UserController.deleteDocument);

// ─────────── USER WALLET ───────────
// A customer can only reach their own wallet.
const ownCustomerWallet = requireSelf('id', 'customer');
router.get('/wallet/:id/balance', ownCustomerWallet, UserController.getWalletBalance);
router.get('/wallet/:id/transactions', ownCustomerWallet, UserController.getWalletTransactions);
router.post('/wallet/:id/setup-pin', ownCustomerWallet, UserController.setupWalletPin);
router.post('/wallet/:id/topup/order', ownCustomerWallet, UserController.createWalletTopupOrder);
router.post('/wallet/:id/topup/verify', ownCustomerWallet, UserController.verifyWalletTopupPayment);
router.post('/wallet/:id/pay-trip', ownCustomerWallet, UserController.payTripWithWallet);

// ─────────── ACCOUNT DELETION ───────────
router.post(
  '/:id/delete/initiate',
  validateParams(UserValidation.idValidation),
  ownAccount,
  UserController.initiateDeleteAccount
);

router.post(
  '/:id/delete/verify-otp',
  validateParams(UserValidation.idValidation),
  ownAccount,
  validateBody(UserValidation.verifyOTPForDeleteValidation),
  UserController.verifyOTPForDelete
);

router.post(
  '/:id/delete/cancel',
  validateParams(UserValidation.idValidation),
  ownAccount,
  UserController.cancelDeleteAccount
);

router.get(
  '/:id/delete/status',
  validateParams(UserValidation.idValidation),
  ownAccount,
  UserController.getDeleteAccountStatus
);

export default router;
