ARG BASE_IMAGE=nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04
FROM ${BASE_IMAGE}

ARG COMFYUI_REF=v0.3.60

ENV DEBIAN_FRONTEND=noninteractive \
	PIP_NO_CACHE_DIR=1 \
	PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
	python3 python3-pip python3-venv git ffmpeg curl ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 --branch "${COMFYUI_REF}" \
	https://github.com/comfyanonymous/ComfyUI.git /opt/ComfyUI \
	&& python3 -m pip install --upgrade pip \
	&& python3 -m pip install -r /opt/ComfyUI/requirements.txt \
	&& python3 -m pip install torch torchvision torchaudio \
		--index-url https://download.pytorch.org/whl/cu128

WORKDIR /opt/ComfyUI
EXPOSE 8188
CMD ["python3", "main.py", "--listen", "0.0.0.0", "--port", "8188"]
