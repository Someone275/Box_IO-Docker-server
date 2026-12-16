# Box IO Docker server

Prebuilt image for the Box IO station. Arduino and ESP32 boards call the device hub on port **5923**. The dashboard is HTTPS on port **443**.

The image on Docker Hub is `someone275/box_io-docker-server`. Tags `latest` and `1.0.0` are already built. The server does not compile Node.

```bash
docker pull someone275/box_io-docker-server:latest
```

| Port | Use |
| --- | --- |
| **5923** | HTTP for Arduino, ESP32, and other boards |
| **80** | Redirects to HTTPS, and the Let’s Encrypt check |
| **443** | Web dashboard |
| **3847** | Dashboard API inside Docker. On BlueOnyx only, published on `127.0.0.1` |

Pick the page for the machine you are installing:

- [Ubuntu](#ubuntu)
- [CentOS](#centos)
- [Red Hat Enterprise Linux](#red-hat-enterprise-linux)
- [BlueOnyx](#blueonyx)

Then use [Start Box IO](#start-box-io) on Ubuntu, CentOS, and Red Hat. BlueOnyx has its own start steps because the panel already listens on ports 80 and 443.

Do not put SSH passwords, the JWT secret, SMTP passwords, or Twilio tokens in git.

## Ubuntu

Ubuntu 24.04. The SSH user in the examples is `user`. Use the account on your machine.

### 1. DNS and ports

Create an **A** record for the dashboard name, such as `boxio.example.com`, pointing at the router’s public WAN address. Forward TCP **80**, **443**, and **5923** to this machine. UDP is not required.

### 2. Update Ubuntu

```bash
sudo apt update
sudo apt upgrade -y
```

### 3. Install Docker Engine

```bash
sudo apt install -y ca-certificates curl git ufw
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a644 /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo ${UBUNTU_CODENAME:-$VERSION_CODENAME}) stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker user
```

Sign out and back in so the docker group applies. `docker version` and `docker compose version` should both print a version.

### 4. Open the firewall

Allow SSH before you enable the firewall.

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 5923/tcp
sudo ufw enable
sudo ufw status
```

Continue at [Start Box IO](#start-box-io).

## CentOS

CentOS Stream 9 or CentOS Stream 10. The commands use `dnf` and firewalld.

### 1. DNS and ports

Create an **A** record for `boxio.example.com` pointing at the public WAN address. Forward TCP **80**, **443**, and **5923** to this machine.

### 2. Update CentOS

```bash
sudo dnf -y upgrade
```

### 3. Install Docker Engine

```bash
sudo dnf -y install dnf-plugins-core git
sudo dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
sudo dnf -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo usermod -aG docker user
```

Sign out and back in. `docker version` and `docker compose version` should both print a version.

If `dnf` cannot find `docker-ce`, the Docker CentOS repository has no build for that exact `$releasever`. Check the folders at `https://download.docker.com/linux/centos/` and use a CentOS Stream release listed there.

### 4. Open firewalld

SELinux can stay enforcing. The compose file labels the nginx files so the container can read them.

```bash
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --permanent --add-service=https
sudo firewall-cmd --permanent --add-port=5923/tcp
sudo firewall-cmd --reload
sudo firewall-cmd --list-all
```

Continue at [Start Box IO](#start-box-io).

## Red Hat Enterprise Linux

Red Hat Enterprise Linux 8, 9, or 10. The host needs a current Red Hat subscription so `dnf` can install packages. This installs Docker Engine from Docker’s RHEL repository. Leave SELinux enforcing.

### 1. DNS and ports

Create an **A** record for `boxio.example.com` pointing at the public WAN address. Forward TCP **80**, **443**, and **5923** to this machine.

### 2. Update Red Hat

```bash
sudo dnf -y upgrade
```

### 3. Install Docker Engine

```bash
sudo dnf -y install dnf-plugins-core git
sudo dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo
sudo dnf -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo usermod -aG docker user
```

Sign out and back in.

```bash
docker version
docker compose version
getenforce
```

`getenforce` should print `Enforcing`.

### 4. Open firewalld

```bash
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --permanent --add-service=https
sudo firewall-cmd --permanent --add-port=5923/tcp
sudo firewall-cmd --reload
sudo firewall-cmd --list-all
```

The compose file mounts the nginx config with the shared SELinux label (`z`). The `boxio-data` volume does not need an extra label.

Continue at [Start Box IO](#start-box-io).

## Start Box IO

Use this section on Ubuntu, CentOS, and Red Hat. On BlueOnyx, use the [BlueOnyx](#blueonyx) section instead. The file `docker-compose.yml` tries to bind ports 80 and 443, which the BlueOnyx panel already owns.

### 1. Clone this repository

```bash
cd ~
git clone https://github.com/Someone275/Box_IO-Docker-server.git
cd ~/Box_IO-Docker-server
```

### 2. Create the secret file

```bash
cp .env.example .env
openssl rand -hex 48
```

Open `.env` and set `JWT_SECRET` to that hex string. One line, no quotes:

```bash
JWT_SECRET=paste_the_hex_here
```

Never commit `.env`. Users, device keys, and layouts are stored in the Docker volume `boxio-data`.

### 3. Pull the image and start

```bash
docker compose pull
docker compose up -d --no-build
docker compose ps
docker compose logs -f --tail=50
```

`docker compose pull` downloads `someone275/box_io-docker-server` from Docker Hub. The compose file sets `pull_policy: always`, so a pull replaces an image that is already on the machine. `docker compose up` does not build it again.

`boxio` and `nginx` should both say Up. Ctrl+C stops following the log. It does not stop the containers. They restart with the machine because the compose file uses `unless-stopped`.

Check the hub from the server:

```bash
curl -sS http://127.0.0.1:5923/health
```

The JSON has `ok` set to true. Port 443 serves the dashboard. The first certificate is self-signed, so the browser warning is expected until the certificate step.

### 4. Issue the HTTPS certificate

From the server, this must print `boxio-http-ok`. From a phone on cellular, `http://boxio.example.com/http-ok` must show the same text.

```bash
curl -sS http://127.0.0.1/http-ok
```

```bash
chmod +x nginx/init-letsencrypt.sh nginx/ensure-certs.sh nginx/issue-cert-dns.sh
DOMAIN=boxio.example.com EMAIL=you@example.com ./nginx/init-letsencrypt.sh
```

Use an email address you can read. If the script times out, port 80 is not reachable from the internet. Use the DNS method. It prints a TXT name and value. Create that record, wait until `dig` shows it, then press Enter:

```bash
EMAIL=you@example.com ./nginx/issue-cert-dns.sh
dig +short TXT _acme-challenge.boxio.example.com
```

The certificate from `init-letsencrypt.sh` lasts 90 days. Let’s Encrypt replaces it when fewer than 30 days remain. Nginx serves a copy of the certificate, so reload it after each renewal. Run the renew script once, then add it to crontab. Cron does not expand `~`. Change `/home/user` if the account name is different. The account must be allowed to run Docker.

```bash
cd ~/Box_IO-Docker-server
chmod +x nginx/renew-cert.sh
sh nginx/renew-cert.sh
(crontab -l 2>/dev/null | grep -v renew-cert.sh; echo '15 3 * * * cd /home/user/Box_IO-Docker-server && /home/user/Box_IO-Docker-server/nginx/renew-cert.sh >>/home/user/boxio-cert-renew.log 2>&1') | crontab -
crontab -l
```

`15 3 * * *` is 03:15 every night. A certificate from `issue-cert-dns.sh` is not renewed by this job. Run that script again before 90 days. On BlueOnyx the panel renews the site certificate, so do not add this crontab there.

### 5. Create the admin account

Open `https://boxio.example.com`. Create the admin user. Generate a device key. It starts with `bx_`. Put that key in the sketch as `BOXIO_AUTH`. On **Device keys**, choose that key and send one compiled file. An ESP32 or ESP8266 takes an application `.bin`. A Teensy 4.1 takes the `.hex` from Export Compiled Binary. The sketch reports its board on every ping. A sketch turns the install on with `BOXIO_OTA` set to 1 before the include. The module checks `/hw/ota` and takes the file from `/hw/ota/bin` only when the reported board matches that file. Create a project, add widgets, choose **Save layout**, then switch to **Live**.

Pin values stay empty until **License** has a trial or a paid year. A year is $30. A trial is 30 days, once per account.

A web page can read one pin when the license is valid:

```text
https://boxio.example.com/public/bx_your_device_key/V0
```

### 6. Update

```bash
cd ~/Box_IO-Docker-server
docker compose pull
docker compose up -d --no-build --force-recreate
docker compose ps
```

`docker compose pull` updates the image from Docker Hub. `pull_policy: always` makes that pull replace the image already on the machine. `docker compose restart` restarts the old container and does not load a new image. The volume stays. `docker compose down` stops them without deleting the volume.

Nginx has its own network and proxies to the app at `boxio:3847`. `keep-up.sh` restarts the app when it stops answering, and the proxy stays up. After this compose file changes, recreate both containers:

```bash
docker compose up -d --force-recreate
```

A 502 or 504 from nginx means that recreate has not happened yet, or the `boxio` container is not running. `docker compose logs --tail=40 boxio nginx` shows which one.

## Export and import

Use this to move the station you are running now onto another machine. Export writes one archive and starts this station again. The archive contains the database, the license, the JWT secret, and the HTTPS certificate. Keep it private and delete it after import.

On this server:

```bash
cd ~/Box_IO-Docker-server
sh scripts/export-data.sh -o ~/boxio-export.tar.gz
```

Copy `boxio-export.tar.gz` to the next server, then:

```bash
cd ~/Box_IO-Docker-server
sh scripts/import-data.sh ~/boxio-export.tar.gz
curl -sk https://127.0.0.1/api/health
rm -f ~/boxio-export.tar.gz
```

On BlueOnyx, add `-f docker-compose.blueonyx.yml` to both commands. Sign in with the same admin account.

## BlueOnyx

BlueOnyx 5212R is AlmaLinux 10. Apache on the panel already listens on ports 80 and 443. Use `docker-compose.blueonyx.yml`. Do not start `docker-compose.yml` on this server.

Sign in as root over SSH. BlueOnyx turns SELinux off, which Docker needs on this panel.

### 1. Install Docker Engine

```bash
dnf -y install dnf-plugins-core git
dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
dnf -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker
docker version
docker compose version
```

### 2. Clone, secret, and start

```bash
cd /root
git clone https://github.com/Someone275/Box_IO-Docker-server.git
cd /root/Box_IO-Docker-server
cp .env.example .env
openssl rand -hex 48
```

Put the hex string in `.env` as `JWT_SECRET`. Then pull the image from Docker Hub:

```bash
docker compose -f docker-compose.blueonyx.yml pull
docker compose -f docker-compose.blueonyx.yml up -d --no-build
docker compose -f docker-compose.blueonyx.yml ps
curl -sS http://127.0.0.1:3847/api/health
```

The dashboard API is only on `127.0.0.1:3847`. The device hub is on `5923`. Ports 80 and 443 are still the panel’s.

### 3. Open port 5923

In the BlueOnyx GUI, open **Server Management**, then **Security**, then **Firewall**, and allow TCP `5923`.

### 4. Create the dashboard site and proxy it

In **Site Management**, create a virtual site for the dashboard name, such as `boxio.example.com`. Point DNS at this server. Turn on SSL and use the panel’s Let’s Encrypt button.

```bash
cd /root/Box_IO-Docker-server
sh blueonyx/install-proxy.sh boxio.example.com
```

The script writes the proxy rules, reloads Apache, and allows TCP 5923 when firewalld is running. Open `https://boxio.example.com` and create the admin account.

If **Network Services**, **Web**, **Nginx** has the SSL proxy turned on, the same script updates that site’s Nginx file so live pin updates can use the websocket. Saving the site in the GUI can rewrite those files. Run the script again if the dashboard stops loading or live updates freeze.

The sketch host is the server’s address and the port is `5923`. Example: `http://203.0.113.10:5923`.

### 5. Update

```bash
cd /root/Box_IO-Docker-server
docker compose -f docker-compose.blueonyx.yml pull
docker compose -f docker-compose.blueonyx.yml up -d --no-build --force-recreate
sh blueonyx/install-proxy.sh boxio.example.com
```

The volume keeps users, device keys, and layouts.

## Docker Hub

Installs pull `someone275/box_io-docker-server:latest`. Compose uses that name unless `.env` sets `BOXIO_IMAGE`.

`push-dockerhub.sh` republishes this checkout when `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` are set. Do not commit the token.

## Build on the server instead

`docker compose up --build -d` builds from this checkout. Use that when you are changing the server. A normal install runs `docker compose pull`, then `docker compose up -d --no-build --force-recreate`.
