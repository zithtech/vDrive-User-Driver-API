declare const jest: any;

const mockQuery = jest.fn();
jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));

import { assertCustomerAccountActive } from '../modules/trip/riderAccount';

const ID = '11111111-2222-4333-8444-555555555555';

beforeEach(() => mockQuery.mockReset());

describe('assertCustomerAccountActive (booking gate)', () => {
  it('lets an active rider book', async () => {
    mockQuery.mockResolvedValue({ rows: [{ status: 'active', notes: null }] });
    await expect(assertCustomerAccountActive(ID)).resolves.toBeUndefined();
    expect(mockQuery.mock.calls[0][1]).toEqual([ID]);
  });

  it('lets a rider still verifying book, as before', async () => {
    mockQuery.mockResolvedValue({ rows: [{ status: 'pending_verification', notes: null }] });
    await expect(assertCustomerAccountActive(ID)).resolves.toBeUndefined();
  });

  const cases: [string, string][] = [
    ['suspended', 'ACCOUNT_SUSPENDED'],
    ['blocked', 'ACCOUNT_BLOCKED'],
    ['inactive', 'ACCOUNT_DISABLED'],
    ['deleted', 'ACCOUNT_DISABLED'],
  ];
  for (const [status, code] of cases) {
    it(`refuses a ${status} rider with ${code} and the admin's reason`, async () => {
      mockQuery.mockResolvedValue({ rows: [{ status, notes: 'Repeated no-shows' }] });
      await expect(assertCustomerAccountActive(ID)).rejects.toMatchObject({
        statusCode: 403,
        code,
        details: { status, notes: 'Repeated no-shows' },
      });
    });
  }

  it('gives a default reason when the admin left none', async () => {
    mockQuery.mockResolvedValue({ rows: [{ status: 'blocked', notes: null }] });
    await expect(assertCustomerAccountActive(ID)).rejects.toMatchObject({
      details: { notes: 'No reason provided by admin' },
    });
  });

  it('is a 404 for an unknown rider', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await expect(assertCustomerAccountActive(ID)).rejects.toMatchObject({ statusCode: 404 });
  });
});
