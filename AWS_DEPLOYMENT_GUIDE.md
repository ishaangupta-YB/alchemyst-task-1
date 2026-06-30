# Simple AWS Deployment Guide

> Deploy the Agent Console on AWS without a domain name.
> No Elastic IP, no Nginx, no DNS. Just an EC2 public IP and port 3000.
> **Trade-off:** no HTTPS without a domain. Do not send real secrets over the chat.

---

## What You Are Deploying

```
Your Browser ──► EC2 Public IP:3000 (HTTP)
                         │
                         ▼
                Next.js custom server (port 3000)
                         │
                         ▼
        agent-server Docker container (port 4747, localhost only)
```

- Only **port 3000** is exposed to the internet.
- The agent backend runs on `127.0.0.1:4747` and is unreachable from outside the EC2 instance.
- The custom `server.js` proxies browser WebSocket traffic on `/ws` to the backend.

---

## Step 1: Launch an EC2 Instance

1. Open **AWS Console → EC2 → Instances → Launch instance**.
2. **Name:** `agent-console`
3. **AMI:** `Ubuntu Server 24.04 LTS (HVM, SSD)`
4. **Instance type:** `t2.micro` or `t3.micro` (Free Tier eligible)
5. **Key pair:** create a new key pair, name it `agent-console-key`, download the `.pem` file, and keep it safe.
6. **Network settings:** create a new security group with these rules:

   | Type | Port | Source |
   |------|------|--------|
   | SSH | 22 | **My IP** |
   | Custom TCP | 3000 | **My IP** (recommended) or `0.0.0.0/0` |

   > Use **My IP** for port 3000 if you always browse from the same network. Use `0.0.0.0/0` only if you need access from multiple locations.

7. **Storage:** default 8 GB works; 20 GB is more comfortable.
8. Click **Launch instance**.
9. Wait for **Instance state** to be **Running**.
10. Copy the **Public IPv4 address** from the EC2 console (for example `3.85.xxx.xxx`).

> The public IP will change if you stop and restart the instance. That is fine for quick use.

---

## Step 2: Install Node.js, Docker, and PM2

From your local terminal, SSH into the instance:

```bash
chmod 400 /path/to/agent-console-key.pem
ssh -i /path/to/agent-console-key.pem ubuntu@YOUR_EC2_PUBLIC_IP
```

Inside EC2, run everything below as one block:

```bash
set -e
export DEBIAN_FRONTEND=noninteractive

sudo apt update && sudo apt upgrade -y

# Node.js 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs

# PM2 process manager
sudo npm install -g pm2

# Docker
sudo apt install -y ca-certificates curl gnupg lsb-release
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(lsb_release -cs) stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io
echo '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
sudo usermod -aG docker ubuntu
newgrp docker
```

---

## Step 3: Copy the Project to EC2

From your local machine, in the project folder:

```bash
cd /path/to/alchemyst-task

# Make sure the project builds first
npm install
npm run build
npm run build:backend

# Copy to the EC2 instance
rsync -avz --exclude node_modules --exclude .next --exclude .git \
  -e "ssh -i /path/to/agent-console-key.pem" \
  ./ \
  ubuntu@YOUR_EC2_PUBLIC_IP:/home/ubuntu/app/
```

> Replace `/path/to/alchemyst-task` with the actual local project path and `YOUR_EC2_PUBLIC_IP` with the EC2 public IP.

---

## Step 4: Build on EC2

Back inside EC2:

```bash
cd /home/ubuntu/app
npm install
npm run build
npm run build:backend
```

If the build runs out of memory on a `t2.micro`/`t3.micro`, add swap:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
```

Then run the build again.

---

## Step 5: Start the Agent Backend

```bash
cd /home/ubuntu/app/agent-server
docker build -t agent-server .
docker run -d --name agent-server \
  --restart unless-stopped \
  -p 127.0.0.1:4747:4747 \
  agent-server
```

Verify it is healthy:

```bash
curl http://127.0.0.1:4747/health
```

Expected response: `{"status":"ok"}`

---

## Step 6: Start the UI with PM2

```bash
cd /home/ubuntu/app
PORT=3000 AGENT_SERVER_PORT=4747 pm2 start npm --name agent-console-ui -- run start
pm2 save
sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u ubuntu --hp /home/ubuntu
pm2 save
```

Verify the UI:

```bash
curl http://127.0.0.1:3000/api/health
```

Expected response includes `{"status":"ok","agentBackendReachable":true,...}`

---

## Step 7: Open the App

In your browser:

```
http://YOUR_EC2_PUBLIC_IP:3000
```

Example:

```
http://3.85.xxx.xxx:3000
```

---

## Step 8: Test It

1. Type `hello` and press Enter.
   - Expected: a greeting streams into the chat panel.
2. Type `report`.
   - Expected: tokens stream, a tool-call card interrupts the stream, then it resumes after the result.
3. Open browser DevTools → **Network → WS**.
   - You should see `/ws` connecting, `USER_MESSAGE` being sent, and frames like `TOKEN`, `TOOL_CALL`, `TOOL_RESULT`, `PING`, `PONG` flowing.

---

## Optional: Run in Chaos Mode

To test reconnections, out-of-order messages, rapid tool calls, and large context:

```bash
sudo docker stop agent-server && sudo docker rm agent-server
cd /home/ubuntu/app/agent-server
docker run -d --name agent-server \
  --restart unless-stopped \
  -p 127.0.0.1:4747:4747 \
  agent-server --mode chaos
```

Refresh the browser and try these messages:

- `report`
- `analyze`
- `lookup`
- `schema` (triggers a 500KB+ context snapshot)
- `long detailed document`

The UI should survive drops, reorder tokens, stack rapid tool calls, and render large snapshots without freezing.

---

## Maintenance Commands

```bash
# View UI logs
pm2 logs agent-console-ui

# Restart UI
pm2 restart agent-console-ui

# Restart backend
sudo docker restart agent-server

# View backend logs
sudo docker logs -f agent-server

# Redeploy after code changes
rsync -avz --exclude node_modules --exclude .next --exclude .git \
  -e "ssh -i /path/to/agent-console-key.pem" \
  /path/to/alchemyst-task/ \
  ubuntu@YOUR_EC2_PUBLIC_IP:/home/ubuntu/app/

ssh -i /path/to/agent-console-key.pem ubuntu@YOUR_EC2_PUBLIC_IP <<'REMOTE'
  cd /home/ubuntu/app
  npm install
  npm run build
  npm run build:backend
  pm2 restart agent-console-ui
  sudo docker restart agent-server
REMOTE
```

---

## Troubleshooting

### Cannot reach `http://YOUR_EC2_PUBLIC_IP:3000`

1. Confirm the instance is **Running** in the EC2 console.
2. Confirm the security group allows inbound **Custom TCP port 3000** from your IP or `0.0.0.0/0`.
3. SSH in and run `pm2 status`. The UI process should be **online**.
4. From EC2, run `curl http://127.0.0.1:3000/api/health`.

### `agentBackendReachable` is `false`

1. Check the container is running: `sudo docker ps`
2. Check backend health: `curl http://127.0.0.1:4747/health`
3. Read logs: `sudo docker logs agent-server`

### Page loads but chat does not work

1. Make sure `npm run build` succeeded on EC2.
2. Check the browser console for errors.
3. Check `pm2 logs agent-console-ui`.

---

## Security Notes

- **No HTTPS:** Without a domain, Let's Encrypt cannot issue a certificate. The connection between your browser and EC2 is plain HTTP.
- **Restrict port 3000:** Use your IP in the security group whenever possible.
- **Public IP changes:** AWS may assign a new public IP on restart. Copy the new one from the EC2 console.
- **SSH key:** Keep the `.pem` file private and set permissions to `400`.
- **No AWS access keys on the instance:** Use IAM roles if the instance needs AWS permissions.

---

## Optional Next Step: Add HTTPS

If you later get a domain:

1. Create an `A` record pointing your domain to the EC2 public IP.
2. Install Nginx and Certbot.
3. Close direct port 3000 access and serve through `https://your-domain.com`.
