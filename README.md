# Expense Tracker Backend

This package contains the server-side application for the shared-expense platform.

## Responsibilities

- Express API server
- MongoDB-backed domain models
- Redis-backed rate limiting and shared state
- Firebase push configuration
- realtime collaboration via Socket.IO
- background jobs and scheduled tasks
- AI, referral, monetization, and expense-domain logic

## Key entry points

- `server.js` — server startup and lifecycle
- `src/app.js` — app middleware and security posture
- `src/routes/index.js` — route structure and access boundaries
- `src/config/env.js` — environment validation and config parsing

## Run locally

```bash
npm install
npm run dev
```

## Useful scripts

- `npm test` — run the backend test suite
- `npm run start` — production server
- `npm run ai:check` — AI feature checks
- `npm run mirror:check` — mirror validations
- `npm run date:check` — date validation checks

## Notes

The repository already contains substantial in-code documentation and architecture notes, but it did not have a project-level README. This file is intended as the starting point for onboarding and maintenance.

For the higher-level system overview, see the root workspace docs in [../docs/architecture.md](../docs/architecture.md) and [../docs/development.md](../docs/development.md).

## Settlement examples

Equal spending does not necessarily mean everyone is settled. Settlement uses
what each member paid **minus what they were allocated**, with recorded payments
also taken into account.

- **Unequal shares:** U1 pays ₹3,000 for U1 and U3; U2 pays ₹3,000 for U2 and
  U3; U3 pays ₹3,000 for U1 and U3. The respective shares are ₹3,000, ₹1,500,
  and ₹4,500. In a continuous group, the only transfer is **U3 → U2: ₹1,500**.
- **Circular shares:** U1 pays for U1 and U2, U2 pays for U2 and U3, and U3
  pays for U3 and U1, ₹3,000 each. Everyone paid and was allocated ₹3,000.
  In a continuous group, this needs **zero transfers**.

Monthly groups simplify each month separately for December 2026 onward.
An equal circular split then needs **zero transfers**. For U1 → U2 ₹4,000,
U3 → U2 ₹500, and U3 → U1 ₹500, the plan is **U1 → U2 ₹3,500** and
**U3 → U2 ₹1,000**. The net recipient is owed ₹4,500. Recording those real
payments clears the month. Earlier periods retain their pairwise dues;
nothing is netted across months, and payment history is not rewritten.
