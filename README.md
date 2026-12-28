# TWB House Buyers — Borrower Portal (Demo)

Minimal single-borrower mortgage note portal for **TWB House Buyers / Texas Wealth Builders**.

Informational + payment only. No leasing, work orders, or collections.

**QuickBooks Online is a payment processor only** — portal Pay posts Journal Entries with principal/interest coded from the local note/amort schedule. QBO is **not** linked to the amortization table, does **not** supply invoice history as the amort source, and does **not** issue invoices.

## Quick start

```bash
cd /workspace/twb-borrower-portal
cp .env.example .env   # already present with demo defaults
npm install
npm start
```

Open **http://localhost:3847**

| Item | Value |
|------|--------|
| Demo cell phone | set in `note.borrower.phone` / `DEMO_BORROWER_PHONE` |
| Demo password | set with `DEMO_BORROWER_PASSWORD`. The login page does not show it. |
| Default port | `3847` |

Dev with auto-reload: `npm run dev`

## Routes

| Path | Description |
|------|-------------|
| `/login` | Demo borrower sign-in (session cookie) |
| `/dashboard` | Balance, next payment split, YTD interest, recent history, signed deed and note downloads |
| `/documents/deed-of-trust` | Signed deed of trust PDF (sign-in required) |
| `/documents/promissory-note` | Signed promissory note PDF (sign-in required) |
| `/pay` | ACH-only Square bank draft for the amount due. The note updates when Square reports the transfer complete. When GoHighLevel is configured, the borrower also gets a Spanish SMS receipt when the draft is submitted, cleared, or not completed |
| `/receipt/:id` | Confirmation + principal/interest + QBO status |
| `/amortization` | Local schedule from `data/amortization.json` (independent of QBO) |
| `/settings/qbo` | QBO connection status + **Connect QuickBooks** OAuth |
| `/oauth/connect` | Starts Intuit OAuth authorize redirect |
| `/oauth/callback` | OAuth redirect URI — exchanges code, stores tokens |
| `/health` | JSON health + QBO readiness |
| `POST /mcp` | Read-only loan status for the voice agent. Bearer token required. No borrower session |

## Voice agent loan lookup

`POST /mcp` is a stateless [MCP Streamable HTTP](https://modelcontextprotocol.io) endpoint for the hosted voice agent. It exposes one read-only tool, `get_loan_status`. It does not use the borrower session, and it does not call Square or QuickBooks.

Send `Authorization: Bearer <AGENT_API_TOKEN>`. The token is the `AGENT_API_TOKEN` environment variable. A missing token, a wrong token, and an empty `AGENT_API_TOKEN` all get `401`. The comparison is constant time.

Public URL: `https://servicing.txwbllc.com/mcp`

Tool input:

```json
{ "identifier": "<cell phone or note number>" }
```

`identifier` is the borrower cell phone or the loan note number. Phone numbers may include spaces, dashes, parentheses, or a leading `+1`.

Tool output when a loan matches:

| Field | Meaning |
| --- | --- |
| `found` | `true` |
| `asOf` | Timestamp of the amount-due calculation |
| `amountDue` | Full amount currently due |
| `principalBalance` | Unpaid principal |
| `minimumPayment` | Monthly payment plus late fees due |
| `lateFeesDue` | Late fees due |
| `nextDueDate` | Next payment due date on the note |
| `monthlyPayment` | Monthly payment amount |
| `paymentStatus.lastPaymentDate` | America/Chicago date the last payment was submitted, or of an unposted bank draft when nothing has posted |
| `paymentStatus.lastPaymentAmount` | Amount of that payment |
| `paymentStatus.lastPaymentPosting` | `posted`, `pending`, or `none` |
| `paymentStatus.bankDraftPending` | Whether a bank draft is still open |
| `paymentStatus.pendingDraftAmount` | Amount of that draft, or `null` |

When nothing matches, the tool returns `found: false` and a message, and no loan fields. Live figures come from the portal ledger (`TWB_DATA_DIR`), not from the seed files in `data/`.

## Sample note — Murillo

- Borrower: Jorge & Daniella Murillo (login = cell phone + password). The sign-in page does not display the password.
- Property: 405 Habanero, Donna, TX 78537 (Hidalgo County)
- Note: **$59,590** · **9.68%** · payment **$562.28** · first payment **5/1/2017**
- Data: `data/note.json`, `data/payments.json`, `data/amortization.json` (local; not from QBO)

UI and footer are clearly labeled **DEMO**.

## Environment variables

See `.env.example`. ACH SMS receipts use `GHL_API_TOKEN` (or `GHL_TWB_PIT_TOKEN`), optional `GHL_FROM_NUMBER`, and `note.borrower.ghlContactId` or `GHL_BORROWER_CONTACT_ID`. If the token or contact id is missing, the portal skips the text and still records the payment.

| Variable | Purpose |
|----------|---------|
| `PORT` | HTTP port (default 3847) |
| `SESSION_SECRET` | Express session secret |
| `DEMO_BORROWER_PHONE` / `DEMO_BORROWER_PASSWORD` | Single demo login (cell + temp password) |
| `QBO_CLIENT_ID` / `QBO_CLIENT_SECRET` | Intuit Developer app OAuth client |
| `QBO_REDIRECT_URI` | Must match Intuit app exactly (default `http://localhost:3847/oauth/callback`) |
| `QBO_ENVIRONMENT` | `sandbox` (default) or `production` |
| `QBO_REALM_ID` | Company id (optional if obtained via `/oauth/callback`) |
| `QBO_REFRESH_TOKEN` / `QBO_ACCESS_TOKEN` | Optional manual tokens; prefer Connect flow |
| `QBO_BANK_DEPOSIT_ACCOUNT_ID` | Debit: Undeposited Funds or Bank |
| `QBO_PRINCIPAL_INCOME_OR_ASSET_ACCOUNT_ID` | Credit: Note Receivable (asset) |
| `QBO_INTEREST_INCOME_ACCOUNT_ID` | Credit: Interest Income |
| `SQUARE_ENVIRONMENT` | `sandbox` or `production` |
| `SQUARE_APPLICATION_ID` / `SQUARE_LOCATION_ID` | Square Web Payments SDK (public) |
| `SQUARE_ACCESS_TOKEN` | Server-side Payments API token |
| `SQUARE_WEBHOOK_NOTIFICATION_URL` / `SQUARE_WEBHOOK_SIGNATURE_KEY` | `payment.updated` signature check |

**Without QBO vars**, payments still succeed locally. Receipt shows **Pending QuickBooks sync**.

Tokens from Connect are written to `data/qbo-tokens.json` (gitignored). Rotated refresh tokens are persisted there after each refresh.

## Payment behavior

1. `/pay` shows one button: pay the amount due from a bank account. There is no card field and no PayPal link.
2. The browser uses Square's Web Payments SDK. Plaid returns a one-time `bauth:` token. The server charges that token for the amount it calculated, in cents.
3. The draft is saved in `data/ach-intents.json` and on the Square payment. The note balance does not change yet. A deploy can wipe the local file; the Square payment still carries the snapshot, and the portal rebuilds the draft from it. Set `TWB_DATA_DIR` to a persistent disk so the note itself survives deploys.
4. Square calls `POST /webhooks/square` when the transfer finishes (usually 2 to 3 business days). `COMPLETED` for the same amount applies the snapshotted installments. `FAILED` leaves the balance alone.
5. A second draft is blocked while one is still processing. QuickBooks is not posted from this page.

## QuickBooks Online — Jason setup checklist

### Accounting mapping (seller-financed note)

Each portal payment posts **one Journal Entry** (same accounts every time):

| Side | Account type | Example name | Env var |
|------|--------------|--------------|---------|
| Debit (total) | Bank **or** Other Current Asset (Undeposited Funds) | Undeposited Funds / Operating Checking | `QBO_BANK_DEPOSIT_ACCOUNT_ID` |
| Credit (principal) | Other Current Asset | Note Receivable — Murillo / 405 Habanero | `QBO_PRINCIPAL_INCOME_OR_ASSET_ACCOUNT_ID` |
| Credit (interest) | Income | Interest Income — Seller Finance | `QBO_INTEREST_INCOME_ACCOUNT_ID` |

Create those accounts in the TWB QBO company if needed. Copy each account **Id**.

### Intuit Developer app + OAuth (in-portal)

1. Go to [https://developer.intuit.com](https://developer.intuit.com) and sign in with the Intuit account tied to the TWB QBO company.
2. **Create an app** → **QuickBooks Online and Payments** (Accounting scope is enough for Journal Entries).
3. Copy **Client ID** and **Client Secret** into `.env` (`QBO_CLIENT_ID`, `QBO_CLIENT_SECRET`). Development keys for sandbox; Production keys for live.
4. Add Redirect URI **exactly**: `http://localhost:3847/oauth/callback` (or your deployed URL + `/oauth/callback`). Set `QBO_REDIRECT_URI` to match.
5. Set `QBO_ENVIRONMENT=sandbox` until you intentionally switch to production.
6. Fill the three account ID env vars from that company’s Chart of Accounts.
7. Restart `npm start`, sign in to the portal, open **QuickBooks** (`/settings/qbo`), click **Connect QuickBooks**.
8. Approve access on Intuit; callback stores `realmId` + tokens in `data/qbo-tokens.json`.
9. Make a demo payment — receipt should show **Synced** with a JE id when credentials and accounts are valid.

**Alternate:** Intuit OAuth 2.0 Playground with scope `com.intuit.quickbooks.accounting`, then paste realmId / refresh token into `.env` (Connect flow preferred).

### Notes / blockers

- You need a registered Intuit app, correct redirect URI, realm id, and tokens before live posts.
- Refresh tokens can rotate; this app persists new tokens to `data/qbo-tokens.json`.
- Do **not** commit Client Secrets or tokens.
- Sandbox vs production: wrong environment + realm combination fails the API call; local payment still succeeds.
- QBO does not drive amort; do not use QBO invoices for this note.

## Stack

- Node.js 18+ · Express · EJS · express-session · dotenv
- Persistence: JSON files under `data/`
- QBO: OAuth2 authorize + code exchange + refresh-token + Journal Entry (no required npm QBO SDK)

## Non-goals

Multi-borrower admin, leasing, work orders, collections, QBO invoicing, QBO-as-amort-source. ACH receipts may be sent by GoHighLevel SMS when `GHL_API_TOKEN` or `GHL_TWB_PIT_TOKEN` is set.
