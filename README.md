# Email Classifier Worker

Cloudflare Worker that scans unread Gmail messages, classifies them with Workers AI, and applies matching Gmail labels.

## Setup

1. Install dependencies:

   ```sh
   npm install
   ```

2. Configure Cloudflare secrets:

   ```sh
   npx wrangler secret put GMAIL_CLIENT_ID
   npx wrangler secret put GMAIL_CLIENT_SECRET
   npx wrangler secret put GMAIL_REFRESH_TOKEN
   ```

3. Create matching Gmail labels:

   - `1: urgent`
   - `2: action needed`
   - `3: follow up`
   - `4: awaiting reply`
   - `5: meeting`
   - `6: fyi`
   - `7: done`
   - `8: payment`
   - `9: newsletter`
   - `10: marketing`

## Development

```sh
npm run dev
```

## Validation

```sh
npm run check
```

## Deploy

```sh
npm run deploy
```
