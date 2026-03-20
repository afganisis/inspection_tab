# FMCSA Portal API

API server for extracting inspection, crash, and alert data from the FMCSA Portal (portal.fmcsa.dot.gov).

Logs in via Puppeteer through Login.gov, extracts data from Dojo grids, serves it as JSON.

## Quick Start

```bash
npm install
node server.js
```

Open **http://localhost:4001/docs** for Swagger UI.

## First Run

1. Add credentials to `passwords.json`:
```json
{
  "user@email.com": "password"
}
```

2. Add backup codes to `codes/user_email_com.txt` (one per line):
```
ABCD-1234-EFGH
WXYZ-5678-IJKL
```

3. Start server: `node server.js`

4. Fetch data: `GET http://localhost:4001/api/portal/data?refresh=true`

## API Endpoints

### Data (cached, instant)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/inspections` | All inspections (22 fields: VIN, plate, OOS, level...) |
| `POST` | `/api/crashes` | All crashes (fatalities, injuries, state, VIN...) |
| `POST` | `/api/alerts` | All alerts |
| `GET` | `/api/portal/data` | All data combined (inspections + crashes + alerts) |
| `GET` | `/api/portal/summary` | Stats only (counts, OOS rate) |

### Extraction (triggers Puppeteer, ~38 sec)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/portal/data?refresh=true` | Fresh extraction from FMCSA Portal |

### Session Management

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/session` | Login (body: `{username, password, backupCode?}`) |
| `GET` | `/api/session?username=x` | Check session status |
| `DELETE` | `/api/session?username=x` | Destroy session |
| `GET` | `/api/codes/:username` | Check remaining backup codes |

### System

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/health` | Health check |

## Example Requests

```bash
# Get inspections
curl -X POST http://localhost:4001/api/inspections

# Get crashes
curl -X POST http://localhost:4001/api/crashes

# Get alerts
curl -X POST http://localhost:4001/api/alerts

# Get summary stats
curl http://localhost:4001/api/portal/summary

# Fresh extraction from portal (~38 sec)
curl http://localhost:4001/api/portal/data?refresh=true

# Run extraction script directly
node extract-all.js
```

## Response Examples

### POST /api/inspections
```json
{
  "dot": "3684896",
  "company": "SLIMS LOGISTICS LLC",
  "count": 22,
  "oosCount": 4,
  "inspections": [
    {
      "id": "84848360",
      "status": "NO",
      "report": "WA-X769007526",
      "date": "05/29/2025",
      "postDate": "06/03/2025",
      "inspectionLevel": "FULL",
      "oos": "0",
      "driver": "NURKAS DZHAKUPOV",
      "vin": "3AKJHHDR8LSLR0382",
      "plate": "P1279025",
      "hm": ""
    }
  ]
}
```

### POST /api/crashes
```json
{
  "dot": "3684896",
  "company": "SLIMS LOGISTICS LLC",
  "count": 1,
  "crashes": [
    {
      "id": "5057056",
      "status": "NONE",
      "reportNumber": "OR2025430331",
      "date": "11/03/2025",
      "postDate": "12/04/2025",
      "state": "OR",
      "fatalities": "0",
      "injuries": "0",
      "driver": "AKYLAI KAPYRBEKOVA",
      "vin": "3AKJHHDRXLSLL5531",
      "plateState": "IL",
      "plate": "P1284067"
    }
  ]
}
```

### GET /api/portal/summary
```json
{
  "dot": "3684896",
  "company": "SLIMS LOGISTICS LLC",
  "lastExtraction": "2026-03-20T20:01:55.284Z",
  "inspectionCount": 22,
  "crashCount": 1,
  "alertCount": 0,
  "oosCount": 4,
  "oosRate": "18.2%"
}
```

## Project Structure

```
server.js         — Express API server (port 4001)
fmcsa.js          — Puppeteer login via Login.gov
extract-all.js    — Data extraction from portal
swagger.json      — OpenAPI 3.0 docs
passwords.json    — Login credentials (DO NOT COMMIT)
portal_data.json  — Last extraction result
codes/            — Backup codes per user
profiles/         — Chrome profiles per user
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `4001` | Server port |
| `HOST` | `127.0.0.1` | Server host |
| `API_KEY` | _(none)_ | API key for auth (dev mode if not set) |
| `HEADLESS` | `true` | Set `false` to show Chrome window |
| `BEHIND_HTTPS_PROXY` | _(none)_ | Set `true` if behind TLS proxy |

## Performance

| Step | Time |
|------|------|
| Login (remember_device) | ~23s |
| Login (2FA backup code) | ~50s |
| Home page | ~1.5s |
| Inspections (full details) | ~8s |
| Crashes (full details) | ~6s |
| **Total (remember_device)** | **~38s** |
