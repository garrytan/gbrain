defmodule GBrain.Branding.PlateJob do
  @moduledoc """
  Fire-and-forget background job for one press-plate generation.

  Spawns a supervised Task that runs the OpenAI call AND the bucket
  upload — both happen outside the LiveView that triggered them. If
  the operator closes the tab mid-generation, the Task keeps running
  to completion and the plate lands in the bucket. On reconnect, the
  plate shows up in the gallery via the usual `list_plates/1` flow;
  there's no in-flight state we try to recover.

  Progress is broadcast on a per-job PubSub topic so the originating
  LV can still render the bytes immediately + drop the new plate
  into history while it's alive. Subscribers that aren't around to
  see the broadcast just miss it — there's no buffering. That's the
  whole point: the storage layer is authoritative, the UI is a view.

  ## Lifecycle

      {:ok, job} = PlateJob.spawn(subject, opts)
      Phoenix.PubSub.subscribe(GBrain.PubSub, job.topic)

  …then the LV handles three message shapes:

    * `{:plate_job_image, job_id, image}` — OpenAI returned bytes;
      render them immediately as a data URL while the bucket
      upload is still in flight.
    * `{:plate_job_done, job_id, plate}` — bucket upload finished;
      the plate is durable, prepend the resolved Plate struct to
      history.
    * `{:plate_job_failed, job_id, reason}` — anything went wrong
      anywhere. The operator's recourse is to pull the proof
      again — there's no built-in retry.

  Worker crashes that escape `run/5`'s try block are caught by
  `Task.Supervisor.start_child` (the Task dies cleanly) but no
  failure broadcast goes out — the LV sees the job as still in
  flight forever in that case. Wrap aggressively.
  """

  alias GBrain.Branding.{ImageGenerator, Plate, PlateStore}

  @sup GBrain.Branding.GeneratorTaskSup
  @pubsub GBrain.PubSub

  @type job :: %{job_id: String.t(), ts: String.t(), slug: String.t(), topic: String.t()}

  @doc """
  Kick off one plate generation. Returns a `%{job_id, ts, slug,
  topic}` map; the caller subscribes to `topic` to receive
  progress messages.

  Accepts the same options as `GBrain.Branding.ImageGenerator.generate/2`.
  """
  @spec spawn(String.t(), keyword()) :: {:ok, job}
  def spawn(subject, opts \\ []) when is_binary(subject) do
    job_id = generate_id()
    ts = PlateStore.timestamp()
    slug = PlateStore.slugify(subject)
    topic = topic(job_id)

    {:ok, _pid} =
      Task.Supervisor.start_child(@sup, fn -> run(subject, opts, job_id, ts, slug, topic) end)

    {:ok, %{job_id: job_id, ts: ts, slug: slug, topic: topic}}
  end

  @doc "Topic a caller subscribes to to receive progress for `job_id`."
  @spec topic(String.t()) :: String.t()
  def topic(job_id) when is_binary(job_id), do: "plate_job:#{job_id}"

  defp generate_id, do: Base.url_encode64(:crypto.strong_rand_bytes(9), padding: false)

  defp run(subject, opts, job_id, ts, slug, topic) do
    try do
      do_run(subject, opts, job_id, ts, slug, topic)
    rescue
      e ->
        broadcast(topic, {:plate_job_failed, job_id, {:crashed, Exception.message(e)}})
    catch
      :exit, reason ->
        broadcast(topic, {:plate_job_failed, job_id, {:exited, reason}})
    end
  end

  defp do_run(subject, opts, job_id, ts, slug, topic) do
    case ImageGenerator.generate(subject, opts) do
      {:ok, image} ->
        # Annotate with the ts/slug we minted up front so the
        # LV can build the proxy URL the moment it gets the
        # bytes — bucket-upload latency is shaved off the
        # visible-to-the-operator timeline.
        image = Map.merge(image, %{ts: ts, slug: slug, job_id: job_id})
        broadcast(topic, {:plate_job_image, job_id, image})

        case upload(image, ts, slug, opts) do
          {:ok, plate} ->
            broadcast(topic, {:plate_job_done, job_id, plate})

          {:error, reason} ->
            broadcast(topic, {:plate_job_failed, job_id, {:upload, reason}})
        end

      {:error, reason} ->
        broadcast(topic, {:plate_job_failed, job_id, reason})
    end
  end

  defp upload(image, ts, slug, opts) do
    req_options = Keyword.get(opts, :req_options, [])
    orig_key = PlateStore.plate_key(ts, slug, "original.png")
    meta_key = PlateStore.plate_key(ts, slug, "meta.json")
    meta = Plate.build_meta(image, ts, slug)

    with {:ok, _} <-
           PlateStore.put(orig_key, image.bytes,
             content_type: image.mime,
             cache_control: "public, max-age=31536000, immutable",
             req_options: req_options
           ),
         {:ok, _} <-
           PlateStore.put(meta_key, Jason.encode!(meta),
             content_type: "application/json",
             cache_control: "public, max-age=60",
             req_options: req_options
           ) do
      {:ok, Plate.from_meta(meta)}
    end
  end

  defp broadcast(topic, msg), do: Phoenix.PubSub.broadcast(@pubsub, topic, msg)
end
