defmodule GBrainWeb.Ministry.HarnessActivityLiveTest do
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  import Ecto.Query, only: [from: 2]

  alias GBrain.Harnesses.AdminBus
  alias GBrain.Inference.Usage
  alias GBrain.Machines
  alias GBrain.Machines.Transition, as: MachineTransition
  alias GBrain.Repo

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)
    Application.put_env(:gbrain, :admin_emails, ["brad@overton.xyz"])

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :admin_emails, prior),
        else: Application.delete_env(:gbrain, :admin_emails)
    end)

    :ok
  end

  defp signed_in(conn, user_id) do
    Plug.Test.init_test_session(conn, %{"user_id" => user_id})
  end

  defp admin_conn(conn) do
    admin = user_fixture(email: "brad@overton.xyz")
    {signed_in(conn, admin.id), admin}
  end

  defp insert_transition!(machine_id, attrs) do
    %{
      machine_id: machine_id,
      from_status: attrs[:from_status],
      to_status: attrs[:to_status] || "running",
      source: attrs[:source] || "brains",
      reason: attrs[:reason],
      metadata: attrs[:metadata],
      occurred_at: attrs[:occurred_at] || DateTime.utc_now()
    }
    |> MachineTransition.changeset()
    |> Repo.insert!()
  end

  defp insert_usage!(harness, attrs) do
    base = %{
      harness_id: harness.id,
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      endpoint: "messages",
      status: "ok",
      upstream_status: 200,
      input_tokens: 1_500_000,
      output_tokens: 25_000,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cost_cents: 250,
      duration_ms: 80
    }

    %Usage{}
    |> Usage.changeset(Map.merge(base, attrs))
    |> Repo.insert!()
  end

  describe "mount" do
    test "renders the brain header for an admin", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org, name: "Watch SF")

      {:ok, _lv, html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      assert html =~ "Watch SF"
      assert html =~ "Waiting for events"
      # Diagnostics block renders even when no transitions / no inference exist.
      assert html =~ "Diagnostics"
      assert html =~ "No transitions yet."
      assert html =~ "No inference calls in the last 30 days."
      # No machine row → the "not provisioned" copy renders.
      assert html =~ "No machine row"
      # No fly_detail → Fly section says so.
      assert html =~ "No Fly detail row"
      # Debug commands list renders with the harness id substituted.
      assert html =~ "mix gbrain.harness.info"
      assert html =~ "HARNESS=#{harness.id}"
    end

    test "renders machine + fly_detail + health when present", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org, name: "Watch SF")

      {harness, machine} =
        with_machine(harness, %{adapter: :fly, status: :running, external_id: "ext-123"})

      Repo.update_all(
        from(m in GBrain.Machines.Machine, where: m.id == ^machine.id),
        set: [endpoint_url: "http://gbrain-app-#{machine.id}.flycast:18789"]
      )

      {:ok, _detail} =
        Machines.upsert_fly_detail(%{
          machine_id: machine.id,
          app_name: "gbrain-app-#{machine.id}",
          fly_machine_id: "fly-machine-abc",
          fly_region: "sjc",
          volume_id: "vol_xyz",
          private_host: "gbrain-app-#{machine.id}.internal"
        })

      # Health row → exercises the harness_health rendering branch.
      now = DateTime.utc_now()

      Repo.insert!(%GBrain.Machines.Health{
        machine_id: machine.id,
        status: :healthy,
        consecutive_failures: 0,
        last_probed_at: now,
        last_l1: "ok",
        last_l2: "ok"
      })

      # A transition row with a reason → exercises the timeline branch
      # *and* the `:if={t.reason}` clause inside the loop.
      insert_transition!(machine.id,
        to_status: "running",
        from_status: "pending",
        source: "brains",
        reason: "first boot"
      )

      {:ok, _lv, html} =
        live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      # Machine block fields render.
      assert html =~ "fly"
      assert html =~ "running"
      assert html =~ "ext-123"
      assert html =~ "flycast:18789"
      # Health fields render.
      assert html =~ "healthy"
      assert html =~ "health_status"
      # Fly detail fields render.
      assert html =~ "gbrain-app-#{machine.id}"
      assert html =~ "fly-machine-abc"
      assert html =~ "sjc"
      assert html =~ "vol_xyz"
      # Fly dashboard link rendered with both ids interpolated.
      assert html =~ "https://fly.io/apps/gbrain-app-#{machine.id}/machines/fly-machine-abc"
      # Timeline row with reason rendered.
      assert html =~ "first boot"
      assert html =~ "pending → running"
    end

    test "health row with no last_probed_at renders the '(never)' fallback", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)
      {harness, machine} = with_machine(harness, %{adapter: :docker, status: :running})

      # Health row exists but last_probed_at is nil — exercises
      # `format_at_full(nil)` (the "(never)" head).
      Repo.insert!(%GBrain.Machines.Health{
        machine_id: machine.id,
        status: :unknown,
        consecutive_failures: 0,
        last_probed_at: nil
      })

      {:ok, _lv, html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      assert html =~ "(never)"
      assert html =~ "health_status"
    end

    test "machine without a health row shows the '(no probe yet)' fallback", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)
      {harness, _machine} = with_machine(harness, %{adapter: :docker, status: :pending})

      {:ok, _lv, html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      assert html =~ "(no probe yet)"
      # Docker adapter without fly_detail → fallback copy renders.
      assert html =~ "No Fly detail row"
    end

    test "renders inference rollup when usage rows exist", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)

      # One row inside 24h, another inside the 7d (older than 24h) — exercises
      # the by_model list (line 331-333) and large-token formatter branches.
      insert_usage!(harness, %{
        input_tokens: 1_500_000,
        output_tokens: 25_000,
        cost_cents: 250
      })

      {:ok, _lv, html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      # by_model row visible.
      assert html =~ "claude-haiku-4-5-20251001"
      # format_tokens(>= 1M) → "1.5M"
      assert html =~ "1.5M"
      # format_tokens(>= 1K) → "25.0K"
      assert html =~ "25.0K"
      # Cost row renders. Reports.summary recomputes cost via Pricing, not
      # the stamped column: haiku is 100¢/M input + 500¢/M output, so
      # 1_500_000 in + 25_000 out → 150¢ + 12.5¢ ≈ 162¢ → "$1.62".
      assert html =~ "1.62"
      # Singular "call" branch — plural(1).
      assert html =~ "1 call"
      refute html =~ "No inference calls in the last 30 days."
    end
  end

  describe "AdminBus stream" do
    test "appends events from the AdminBus as they're broadcast", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)

      {:ok, lv, _html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      :ok =
        AdminBus.broadcast(harness.id, %{
          kind: :chat_error,
          source: :test_runner,
          summary: "ping failed"
        })

      # `render(lv)` flushes the pending PubSub message into a render cycle
      # before sampling the HTML — without it the broadcast can race the
      # assertion. The render itself returns the latest HTML.
      html = render(lv)
      assert html =~ "ping failed"
      assert html =~ "chat_error"
      assert html =~ "test_runner"
    end

    test "renders each documented kind with its own color class", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)

      {:ok, lv, _html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      # Fire one event per documented kind so the kind_border/kind_text clauses
      # are all exercised. `:other` exercises the fallback head.
      for {kind, expected} <- [
            {:chat_user_message, "border-info"},
            {:chat_assistant_reply, "border-success"},
            {:chat_error, "border-error"},
            {:lifecycle, "border-warning"},
            {:pairing, "border-secondary"},
            {:exec, "border-base-content/30"},
            {:other, "border-base-content/20"}
          ] do
        :ok =
          AdminBus.broadcast(harness.id, %{
            kind: kind,
            source: :seed,
            summary: "#{kind} happened"
          })

        html = render(lv)
        assert html =~ Atom.to_string(kind)
        assert html =~ expected
      end
    end

    test "events with a detail payload render the expander", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)

      {:ok, lv, _html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      :ok =
        AdminBus.broadcast(harness.id, %{
          kind: :exec,
          source: :seed,
          summary: "ran command",
          detail: %{cmd: "uname -a", exit: 0}
        })

      html = render(lv)
      # Detail expander renders the inspect/2 output.
      assert html =~ "cmd:"
      assert html =~ "uname -a"
      # Counter reflects the appended event.
      assert html =~ "1 /"
    end

    test "events with a non-DateTime :at render the '?' fallback", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)

      {:ok, lv, _html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      # Pass :at as nil — AdminBus.broadcast uses Map.put_new, so an
      # explicit nil sticks through to the LV. Exercises `format_at(_)`.
      :ok =
        AdminBus.broadcast(harness.id, %{
          kind: :other,
          source: :seed,
          summary: "no timestamp",
          at: nil
        })

      html = render(lv)
      assert html =~ "no timestamp"
      assert html =~ ">?<"
    end

    test "events with an empty-map detail do NOT render the expander", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)

      {:ok, lv, _html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      :ok =
        AdminBus.broadcast(harness.id, %{
          kind: :other,
          source: :seed,
          summary: "no detail",
          detail: %{}
        })

      html = render(lv)
      assert html =~ "no detail"
      # The empty-map branch keeps the expander hidden.
      refute html =~ ">detail<"
    end

    test "broadcasts to a different harness id do not leak into this LV", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org, name: "mine")
      other = harness_fixture(org, name: "yours")

      {:ok, lv, _html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")

      :ok =
        AdminBus.broadcast(other.id, %{
          kind: :chat_user_message,
          source: :neighbor,
          summary: "different brain"
        })

      html = render(lv)
      refute html =~ "different brain"
      refute html =~ "neighbor"
    end
  end

  describe "harness id parsing" do
    test "missing harness redirects to admin index", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)

      assert {:error, {:redirect, %{to: path, flash: flash}}} =
               live(conn, ~p"/ministry/harnesses/9999999/activity")

      assert path == ~p"/ministry/harnesses"
      assert flash["error"] =~ "Brain not found"
    end

    test "non-integer harness id redirects to admin index", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)

      assert {:error, {:redirect, %{to: path, flash: flash}}} =
               live(conn, "/ministry/harnesses/not-a-number/activity")

      assert path == "/ministry/harnesses"
      assert flash["error"] =~ "Brain not found"
    end

    test "zero or negative harness id redirects to admin index", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)

      # parse_id rejects n <= 0 even when the integer parses cleanly.
      assert {:error, {:redirect, %{to: path}}} =
               live(conn, "/ministry/harnesses/0/activity")

      assert path == "/ministry/harnesses"
    end
  end

  describe "buffer cap" do
    test "buffer count rises with each broadcast event", %{conn: conn} do
      {conn, _admin} = admin_conn(conn)
      org = org_fixture()
      harness = harness_fixture(org)

      {:ok, lv, html} = live(conn, ~p"/ministry/harnesses/#{harness.id}/activity")
      # Empty initial state.
      assert html =~ "0 /"

      for n <- 1..3 do
        :ok =
          AdminBus.broadcast(harness.id, %{
            kind: :other,
            source: :seed,
            summary: "evt-#{n}"
          })
      end

      html = render(lv)
      assert html =~ "3 /"
      # Newest-first ordering (prepend_capped).
      assert :binary.match(html, "evt-3") <
               :binary.match(html, "evt-1")
    end
  end
end
