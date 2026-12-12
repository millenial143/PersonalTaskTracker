# Synthetic speech fixture used only by the explicit repository fixture command.
FROM debian:bookworm-slim AS fixture
RUN apt-get update && apt-get install -y --no-install-recommends espeak-ng && rm -rf /var/lib/apt/lists/*
USER 65532:65532
ENTRYPOINT ["espeak-ng"]

# CUDA PyTorch is supplied by the official image; pip retains its pinned version.
FROM pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PTS_MODEL_DIR=/models HOME=/tmp XDG_CACHE_HOME=/tmp/.cache HF_HUB_DISABLE_TELEMETRY=1
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN python -m pip install --no-cache-dir -r requirements.txt && python -m pip check
# CTranslate2 dlopen must find CUDA libraries whether the base image supplies
# them as Python wheels, Conda libraries, or system packages. Keep system search.
RUN python -c "from pathlib import Path; import site; paths = [Path(p) / 'nvidia' / name / 'lib' for p in site.getsitepackages() for name in ('cublas', 'cudnn')]; paths += [Path(p) / 'torch' / 'lib' for p in site.getsitepackages()]; paths += [Path('/opt/conda/lib'), Path('/usr/local/cuda/lib64')]; Path('/etc/ld.so.conf.d/pts-whisper-cuda.conf').write_text('\\n'.join(str(p) for p in paths if p.is_dir()) + '\\n')" && ldconfig
RUN mkdir -p /models && chown 65532:65532 /models && chmod 1777 /models
COPY app.py worker.py model_runtime.py gpu_state.py ./
USER 65532:65532
EXPOSE 8000
# Health stays available while the lazy worker/model is unloaded.
HEALTHCHECK --interval=10s --timeout=3s --start-period=1800s --retries=6 CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health',timeout=2).read()"]
CMD ["python", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
