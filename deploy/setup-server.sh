#!/usr/bin/env bash
# Prepares a fresh Ubuntu server: Docker, swap space and a .env with random passwords.
# Safe to run again. It never overwrites an existing .env.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! docker compose version >/dev/null 2>&1; then
  sudo apt-get update
  sudo apt-get install -y docker.io docker-compose-v2 docker-buildx
fi
sudo usermod -aG docker "$USER"

# The server has 2 GB of memory, which is tight while the images are built
if [ ! -f /swapfile ]; then
  sudo fallocate -l 3G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo "/swapfile none swap sw 0 0" | sudo tee -a /etc/fstab >/dev/null
fi

if [ ! -f .env ]; then
  umask 077
  cat > .env <<ENV
COMPOSE_FILE=docker-compose.yml:docker-compose.aws.yml

# Fill in these two
SITE_ADDRESS=
GEMINI_API_KEY=

# Random, made by setup-server.sh
INTERNAL_API_KEY=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)

# Your own admin account, with full access. Visitors can see this address, so keep it made up
SEED_ADMIN_EMAIL=owner-$(openssl rand -hex 3)@acme-demo.example
SEED_ADMIN_PASSWORD=$(openssl rand -hex 12)
SEED_USER_EMAIL=sam.lee@acme-demo.example
SEED_USER_PASSWORD=$(openssl rand -hex 12)

# Questions per day for all visitors together
ASK_TOTAL_PER_DAY=300
ENV
  echo "Created .env. Next, fill in SITE_ADDRESS and GEMINI_API_KEY:  nano .env"
fi
echo "Done. Log out and back in once, so you can use docker without sudo."
