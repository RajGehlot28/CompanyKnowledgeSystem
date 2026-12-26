# Deploying the public demo on AWS

One EC2 server runs everything in Docker: Caddy (HTTPS), Node with the website, the Python RAG service, Qdrant and Postgres. Only Caddy can be reached from the internet. Gemini is the only outside service.

The demo has "Try as Employee" and "Try as Admin" buttons, made-up documents and read-only accounts. **Never put real documents on it.**

## 1. Set a budget alert

In the AWS console, open **Billing and Cost Management > Budgets > Create budget**. Choose a monthly cost budget and add email alerts. Do this before creating the server.

## 2. Create the server

Pick a region close to your visitors, then open **EC2 > Launch instance**.

| Setting | Value |
| --- | --- |
| Image | Ubuntu Server 24.04 LTS |
| Architecture | **64-bit (Arm)** |
| Instance type | `t4g.small` (check that it says "Free tier eligible") |
| Key pair | Create one and keep the `.pem` file safe |
| Network | Allow SSH from **My IP**, allow HTTP and HTTPS from the internet |
| Storage | 30 GB, gp3 |
| Advanced details > Credit specification | Standard, so a busy day can't cost extra |

Then open **Elastic IPs > Allocate**, and **Associate** the address with the server. It keeps the same address after a restart.

## 3. Get a free web address

Sign in at https://www.duckdns.org, add a name, and set its IP to the Elastic IP.

## 4. Install the app

Connect from your computer:

```
ssh -i path/to/key.pem ubuntu@ELASTIC_IP
```

On the server:

```bash
git clone https://github.com/RajGehlot28/CompanyKnowledgeSystem.git app
cd app
bash deploy/setup-server.sh
nano .env      # fill in SITE_ADDRESS (for example my-demo.duckdns.org) and GEMINI_API_KEY
exit
```

Connect again, then:

```bash
cd app
docker compose up -d --build
bash deploy/smoke-test.sh https://my-demo.duckdns.org
```

The first build takes several minutes. The smoke test should end with `All checks passed.`

## Everyday tasks

| Task | Command, inside `app` |
| --- | --- |
| Update to the latest code | `git pull && docker compose up -d --build && docker image prune -f` |
| See what is running | `docker compose ps` |
| Read the logs | `docker compose logs --tail 100 node-backend` |
| Check memory | `docker stats --no-stream` |
| Start again with fresh sample data | `docker compose down -v`, then `docker compose up -d` |

Stopping the server in the EC2 console stops the compute cost. The disk and the Elastic IP still cost a little. The app starts by itself when the server does.

Add the address of `/api/health` to a free uptime checker to hear about problems.

## Limits that protect the bill

| Setting in `.env` | Default | Meaning |
| --- | --- | --- |
| `ASK_TOTAL_PER_DAY` | 300 | Questions per day for all visitors together |
| `DEMO_ASKS_PER_HOUR` | 30 | Questions per visitor and hour |

Also set a spending limit or quota for the Gemini key in Google's console.

## Known limits

- One server: if it fails, the demo is down until it is started again.
- No backups. All data is sample data and is created again on a new server.
- An AWS Free Plan account closes after 6 months or when the credits run out.
