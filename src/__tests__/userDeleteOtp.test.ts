declare const jest: any;

/*
 * Account deletion needs the OTP the app requested for the rider's phone. There used to be a
 * fallback that took a fixed code (123456) or the plain OTP column when no OTP had been requested.
 */

const repo = { findById: jest.fn(), createDeletionRequest: jest.fn() };
const authRepo = { getOtpData: jest.fn(), clearOtpRecord: jest.fn() };
const compareHash = jest.fn();

jest.mock('../modules/users/user.repository', () => ({ UserRepository: repo }));
jest.mock('../modules/auth/auth.repository', () => ({ AuthRepository: authRepo }));
jest.mock('../modules/auth/auth.service', () => ({ AuthService: { compareHash: (...a: any[]) => compareHash(...a) } }));
jest.mock('../modules/referrals/referral.repository', () => ({ ReferralRepository: {} }));
jest.mock('../modules/referrals/referral.controller', () => ({ ReferralController: {} }));
jest.mock('../modules/referrals/referral.service', () => ({ ReferralService: {} }));
jest.mock('../modules/email/email.service', () => ({ EmailService: {} }));
jest.mock('../config/firebase', () => ({ __esModule: true, default: {} }));

import { UserService } from '../modules/users/user.service';

const ID = '11111111-2222-4333-8444-555555555555';
const soon = () => new Date(Date.now() + 60_000).toISOString();

beforeEach(() => {
  for (const f of [repo.findById, repo.createDeletionRequest, authRepo.getOtpData, authRepo.clearOtpRecord, compareHash]) f.mockReset();
  repo.findById.mockResolvedValue({ id: ID, phone_number: '+919840011500', role: 'customer', otp: '4321' });
  repo.createDeletionRequest.mockResolvedValue({ scheduled_deletion_date: '2027-01-24' });
});

describe('verifyOTPForDelete', () => {
  it('refuses the old fixed code and the stored plain OTP when no OTP was requested', async () => {
    authRepo.getOtpData.mockResolvedValue(undefined);
    for (const otp of ['123456', '4321']) {
      await expect(UserService.verifyOTPForDelete(ID, otp, 'x')).rejects.toMatchObject({ statusCode: 400, message: 'Please request a new OTP' });
    }
    expect(repo.createDeletionRequest).not.toHaveBeenCalled();
  });

  it('refuses an expired or wrong OTP', async () => {
    authRepo.getOtpData.mockResolvedValue({ otp_hash: 'h', expires_at: new Date(Date.now() - 1000).toISOString() });
    await expect(UserService.verifyOTPForDelete(ID, '1111', 'x')).rejects.toMatchObject({ message: 'OTP expired' });
    authRepo.getOtpData.mockResolvedValue({ otp_hash: 'h', expires_at: soon() });
    compareHash.mockResolvedValue(false);
    await expect(UserService.verifyOTPForDelete(ID, '123456', 'x')).rejects.toMatchObject({ message: 'Invalid OTP' });
    expect(repo.createDeletionRequest).not.toHaveBeenCalled();
  });

  it('schedules the deletion for the right OTP and uses it up', async () => {
    authRepo.getOtpData.mockResolvedValue({ otp_hash: 'h', expires_at: soon() });
    compareHash.mockResolvedValue(true);
    const out = await UserService.verifyOTPForDelete(ID, '1111', 'Moving');
    expect(compareHash).toHaveBeenCalledWith('1111', 'h');
    expect(authRepo.clearOtpRecord).toHaveBeenCalledWith('+919840011500', 'customer');
    expect(repo.createDeletionRequest).toHaveBeenCalledWith(ID, 'Moving', expect.any(Date));
    expect(out.scheduled_date).toBe('2027-01-24');
  });
});
