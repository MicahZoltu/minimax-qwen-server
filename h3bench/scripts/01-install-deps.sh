#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

TARGET_USER="${SUDO_USER:-$(id -un)}"

echo "=== base packages ==="
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg jq htop tmux nvtop git python3-pip

echo "=== Docker Engine ==="
sudo install -m 0755 -d /etc/apt/keyrings
if [ ! -f /etc/apt/keyrings/docker.gpg ]; then
	curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
fi
if [ ! -f /etc/apt/sources.list.d/docker.list ]; then
	echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
fi
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

echo "=== NVIDIA Container Toolkit ==="
if [ ! -f /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg ]; then
	curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
fi
if [ ! -f /etc/apt/sources.list.d/nvidia-container-toolkit.list ]; then
	curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list >/dev/null
fi
sudo apt-get update
sudo apt-get install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker

if ! id -nG "$TARGET_USER" | grep -qw docker; then
	sudo usermod -aG docker "$TARGET_USER" || true
fi

echo
echo "=== verifying GPU access from a container ==="
sudo docker run --rm --gpus all nvidia/cuda:13.4.2-base-ubuntu24.04 nvidia-smi

echo
echo "DONE. If Docker was just installed, log out and back in for the docker group,"
echo "then verify:  docker run --rm --gpus all nvidia/cuda:13.4.2-base-ubuntu24.04 nvidia-smi"
