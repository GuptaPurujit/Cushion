# Cushion

A dead-simple, completely free, Google-hosted credit-card **unsettled-transaction tracker**.

The only purpose of this app is to understand how much money in your bank is not actually
yours to spend — it's earmarked for your credit-card bill on the due date. Awareness is what
makes personal finance easy, and this is a simple step in that direction.

## What it does

- **Pulls transaction alerts from your email.** A Google Apps Script (`script.google.com`)
  searches Gmail for your banks' credit-card alert emails.
- **Extracts the details with AI.** Each email is sent to the free Gemini API, which pulls out
  the amount, merchant, bank, card, whether it's a spend or a payment/refund, and a category —
  no brittle regex to maintain per bank.
- **Stores everything in one Google Sheet.** The sheet is your database. It also consolidates
  multiple Gmail accounts into a single sheet (run the same script in each account).
- **Shows it in a clean UI.** `Index.html` is served as a web app and reads the sheet, giving
  you "Cushion" — a mobile-friendly app to see your position at a glance.

## The core idea: "still to set aside"

The headline number is **how much cash you still need to move into your credit-card fund** to
be fully covered for what you've charged:

```
Still to set aside = charged − payments/refunds − money you've set aside
```

You keep a separate bank account as a sinking fund for card spends. As you charge cards, you
log the cash you move into that fund. The number drops to zero when you're fully covered — so
the rest of your bank balance reflects money that's actually yours.

## Pieces

| File | Role |
|---|---|
| `Code.gs` | Apps Script: pulls emails, Gemini extraction, writes the sheet, serves the web app, and handles write-backs (edit/delete/add transactions, log transfers). Runs daily at midnight IST. |
| `Index.html` | The Cushion web app UI — coverage gauge, category breakdown, transaction list, and the fund passbook. |
| `cushion-widget.js` | Optional iOS home-screen widget (via the free Scriptable app) that shows "still to set aside" from a published summary of the sheet. |
| `cushion-icon.png` | App / favicon icon. |

## Setup (high level)

1. Create a Google Sheet with a `Spend` tab and a `Fund` tab.
2. Paste `Code.gs` into an Apps Script project in each Gmail account, add your `GEMINI_API_KEY`
   and alert senders, and run it once to authorize.
3. Add a daily time-driven trigger (midnight IST) so it pulls automatically.
4. Deploy `Index.html` as a web app ("Execute as me", "Access: only me") — that URL is your app.
5. (Optional) Add the iOS widget with Scriptable.

## Cost

₹0. No servers, no hosting, no subscriptions — everything runs on Google's free tier plus the
free tier of the Gemini API.
