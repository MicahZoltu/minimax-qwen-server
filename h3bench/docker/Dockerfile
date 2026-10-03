ARG BASE_IMAGE=lmsysorg/sglang:latest
FROM ${BASE_IMAGE}

ARG SGLANG_REF=v0.5.21

ENV DEBIAN_FRONTEND=noninteractive \
	PIP_NO_CACHE_DIR=1

RUN apt-get update && apt-get install -y --no-install-recommends \
	ffmpeg jq curl git unzip ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

RUN git clone https://github.com/sgl-project/sglang.git /opt/sglang-src \
	&& cd /opt/sglang-src \
	&& git checkout "${SGLANG_REF}" \
	&& python3 -m pip install --upgrade -e "python[diffusion]"

RUN command -v sglang

RUN python3 -m pip install --upgrade comfy-kitchen \
	|| echo "WARNING: comfy-kitchen unavailable; the H3 LoRA / INT8 paths may not work"

RUN python3 -c "import torch; print('torch', torch.__version__, 'cuda', torch.version.cuda)"

WORKDIR /workspace
CMD ["/bin/bash"]
