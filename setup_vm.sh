#!/usr/bin/env bash
# ==============================================================================
# Skrip Setup VM Google Cloud untuk BotWA-LMS (Ubuntu / Debian)
# Menginstall: Node.js 22, Git, PM2, dan dependensi Puppeteer Chromium
# ==============================================================================

set -e

echo "=== [1/4] Memperbarui package repository ==="
sudo apt-get update -y

echo "=== [2/4] Menginstall tools dasar dan dependensi Chromium Puppeteer ==="
sudo apt-get install -y \
  curl \
  git \
  wget \
  unzip \
  gnupg \
  ca-certificates \
  fonts-liberation \
  libasound2 \
  libatk-bridge2.0-0 \
  libatk1.0-0 \
  libc6 \
  libcairo2 \
  libcups2 \
  libdbus-1-3 \
  libexpat1 \
  libfontconfig1 \
  libgbm1 \
  libglib2.0-0 \
  libgtk-3-0 \
  libnspr4 \
  libnss3 \
  libpango-1.0-0 \
  libpangocairo-1.0-0 \
  libx11-6 \
  libx11-xcb1 \
  libxcb1 \
  libxcomposite1 \
  libxcursor1 \
  libxdamage1 \
  libxext6 \
  libxfixes3 \
  libxi6 \
  libxrandr2 \
  libxrender1 \
  libxss1 \
  libxtst6 \
  xdg-utils

echo "=== [3/4] Menginstall Node.js 22 LTS (NodeSource) ==="
# puppeteer 25 (scraper) membutuhkan Node >= 22.12
if ! command -v node &> /dev/null || [[ $(node -v | cut -d'.' -f1 | tr -d v) -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

echo "Node version: $(node -v)"
echo "NPM version:  $(npm -v)"

echo "=== [4/4] Menginstall PM2 Global ==="
sudo npm install -g pm2

echo "=== Mengunduh Browser Chrome untuk Puppeteer Scraper ==="
if [ -d "scraper" ]; then
  npx --prefix scraper puppeteer browsers install chrome || true
fi

echo ""
echo "============================================================"
echo " Setup VM Selesai! Server siap menjalankan BotWA-LMS."
echo "============================================================"
