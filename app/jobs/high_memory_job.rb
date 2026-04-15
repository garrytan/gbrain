# Base class for jobs that spike RAM: image generation, video processing,
# OCR, Whisper transcription, TTS synthesis, variant preprocessing.
#
# Why a dedicated queue instead of a shared-key `limits_concurrency` semaphore:
# SolidQueue only allows ONE `limits_concurrency` declaration per class — a
# child's override wipes the parent's. Several heavy jobs already cap themselves
# per-entity (one job per post, one per voice). A dedicated queue stacks
# cleanly with those per-entity caps because it's a different mechanism.
#
# Fleet-wide concurrency = `threads` on the high_memory worker in config/queue.yml.
# Current: 3 threads × worker VMs. Smooths memory spikes without starving
# lighter wildcard work.
#
# Inherit from this class when the job allocates large buffers (images,
# video frames, audio, PDF pages) OR calls an external service that streams
# big binary payloads through Ruby memory.
class HighMemoryJob < ApplicationJob
  queue_as :high_memory
end
