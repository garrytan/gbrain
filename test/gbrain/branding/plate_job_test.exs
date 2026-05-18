defmodule GBrain.Branding.PlateJobTest do
  use ExUnit.Case, async: false

  alias GBrain.Branding.PlateJob

  # 1×1 transparent PNG.
  @fake_png "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="

  setup do
    # ImageGenerator reads from :gbrain, :inference. PlateStore reads
    # from :gbrain, :tigris. Stash both with test-shaped values.
    inf_orig = Application.get_env(:gbrain, :inference, [])
    tig_orig = Application.get_env(:gbrain, :tigris, [])

    on_exit(fn ->
      Application.put_env(:gbrain, :inference, inf_orig)
      Application.put_env(:gbrain, :tigris, tig_orig)
    end)

    Application.put_env(:gbrain, :inference, openai_api_key: "sk-proj-test-fake")

    Application.put_env(:gbrain, :tigris,
      bucket: "test-bucket",
      endpoint_url: "https://example.test",
      access_key_id: "AKIA-TEST",
      secret_access_key: "secret-test",
      region: "auto"
    )

    :ok
  end

  describe "spawn/2 + topic broadcasting" do
    test "happy path: image then done broadcasts; bucket received original.png + meta.json" do
      bucket_log = start_bucket_log()
      plug = fake_combined_plug(bucket_log)

      {:ok, job} = PlateJob.spawn("a kraken", req_options: [plug: plug])

      :ok = Phoenix.PubSub.subscribe(GBrain.PubSub, job.topic)

      job_id = job.job_id
      assert_receive {:plate_job_image, ^job_id, image}, 5_000
      assert image.bytes == Base.decode64!(@fake_png)
      assert image.subject == "a kraken"
      assert image.ts == job.ts
      assert image.slug == job.slug

      assert_receive {:plate_job_done, ^job_id, plate}, 5_000
      assert plate.ts == job.ts
      assert plate.slug == job.slug
      assert plate.subject == "a kraken"

      # Bucket saw two PUTs at the right keys
      keys = bucket_log_keys(bucket_log)
      assert "plates/#{job.ts}/#{job.slug}/original.png" in keys
      assert "plates/#{job.ts}/#{job.slug}/meta.json" in keys
    end

    test "OpenAI failure broadcasts :plate_job_failed; no bucket PUT" do
      plug = fn conn ->
        case conn.host do
          "api.openai.com" ->
            conn
            |> Plug.Conn.put_resp_content_type("application/json")
            |> Plug.Conn.send_resp(429, Jason.encode!(%{"error" => %{"message" => "limit"}}))

          _ ->
            raise "no bucket call should happen on OpenAI failure"
        end
      end

      {:ok, job} = PlateJob.spawn("anything", req_options: [plug: plug])
      :ok = Phoenix.PubSub.subscribe(GBrain.PubSub, job.topic)

      expected = job.job_id

      assert_receive {:plate_job_failed, ^expected, {:http_error, 429, "limit"}}, 5_000
    end

    test "task survives subscriber death" do
      bucket_log = start_bucket_log()
      plug = fake_combined_plug(bucket_log)

      # A fake subscriber that we'll kill before the job finishes.
      victim =
        spawn(fn ->
          # Subscribe inside the victim so killing it cleans up the
          # subscription.
          receive do
            {:subscribe, topic} -> Phoenix.PubSub.subscribe(GBrain.PubSub, topic)
          end

          Process.sleep(:infinity)
        end)

      survivor = self()

      {:ok, job} = PlateJob.spawn("an owl", req_options: [plug: plug])
      send(victim, {:subscribe, job.topic})
      :ok = Phoenix.PubSub.subscribe(GBrain.PubSub, job.topic)

      Process.exit(victim, :kill)
      refute Process.alive?(victim)

      # Survivor (us) still gets the done message — task didn't care
      # that one subscriber died.
      assert_receive {:plate_job_done, job_id, _plate}, 5_000
      assert job_id == job.job_id

      # And the bucket got the original + meta
      _ = survivor
      keys = bucket_log_keys(bucket_log)
      assert length(keys) == 2
    end

    test "messages for other jobs are visible on this topic but addressed by job_id" do
      bucket_log = start_bucket_log()
      plug = fake_combined_plug(bucket_log)

      {:ok, job1} = PlateJob.spawn("first", req_options: [plug: plug])
      {:ok, job2} = PlateJob.spawn("second", req_options: [plug: plug])

      assert job1.job_id != job2.job_id
      assert job1.topic != job2.topic

      :ok = Phoenix.PubSub.subscribe(GBrain.PubSub, job1.topic)

      # We only get messages for job1, never job2
      assert_receive {:plate_job_done, j1_id, _}, 5_000
      assert j1_id == job1.job_id
      refute_received {:plate_job_done, _, _}
    end
  end

  describe "topic/1" do
    test "is a deterministic shape" do
      assert PlateJob.topic("abc") == "plate_job:abc"
    end
  end

  # ── Plug helpers ──────────────────────────────────────────────────

  # A single plug that catches both OpenAI's image-generation
  # endpoint and the Tigris bucket endpoint. Different hosts route
  # to different responders.
  defp fake_combined_plug(bucket_log) do
    fn conn ->
      case conn.host do
        "api.openai.com" ->
          conn
          |> Plug.Conn.put_resp_content_type("application/json")
          |> Plug.Conn.resp(200, Jason.encode!(%{"data" => [%{"b64_json" => @fake_png}]}))

        "example.test" ->
          {:ok, body, conn} = Plug.Conn.read_body(conn)
          :ets.insert(bucket_log, {conn.request_path, byte_size(body)})
          Plug.Conn.send_resp(conn, 200, "")
      end
    end
  end

  defp start_bucket_log do
    name = :"bucket_log_#{System.unique_integer([:positive])}"
    :ets.new(name, [:public, :named_table, :duplicate_bag])
  end

  defp bucket_log_keys(table) do
    :ets.tab2list(table)
    |> Enum.map(fn {path, _size} ->
      # PUT URL is /<bucket>/<key>; we want the key
      "/" <> rest = path
      ["test-bucket", key] = String.split(rest, "/", parts: 2)
      key
    end)
    |> Enum.uniq()
  end
end
