defmodule GBrain.OpenClaw.PairingIntegrationTest do
  use GBrain.DataCase, async: false

  @moduledoc """
  End-to-end check: a fresh Docker container running the gbrain-runtime
  image pairs with the mothership over WS and round-trips a method
  call. Fails loud the moment the openclaw protocol, the gateway
  config, the runtime image build, or our auto-pair flow regress in a
  way the unit tests can't catch.

  **Slow on purpose** — boots a real container. Tagged `:integration`
  so `mix test` (default) doesn't run it. Run explicitly:

      mix test --include integration

  Skips with a clear message if `gbrain-runtime:dev` isn't built (we
  don't want CI failures attributed to "ran integration without first
  running `mix gbrain.runtime.build`").
  """

  @moduletag :integration

  alias GBrain.Harnesses.Machine
  alias GBrain.Infra.Adapters.Docker
  alias GBrain.OpenClaw.{Credential, Pairing}

  import GBrain.TestHelpers

  setup_all do
    case System.cmd("docker", ["images", "-q", "gbrain-runtime:dev"], stderr_to_stdout: true) do
      {"", 0} ->
        # No image — skip cleanly. Tell the operator how to fix it.
        ExUnit.configure(exclude: [:integration])

        IO.puts(
          "\n[integration] skipping: gbrain-runtime:dev image not found. " <>
            "Run `mix gbrain.runtime.build` first.\n"
        )

        :ok

      {_id, 0} ->
        :ok
    end
  end

  setup do
    # Real Docker adapter for this test — config flips so the rest of
    # the suite that uses Stub stays unaffected (we're async: false).
    prior_adapter = Application.get_env(:gbrain, :machine_adapter)
    prior_pairing = Application.get_env(:gbrain, :openclaw_pairing_module)

    Application.put_env(:gbrain, :machine_adapter, Docker)
    Application.put_env(:gbrain, :openclaw_pairing_module, Pairing)

    on_exit(fn ->
      Application.put_env(:gbrain, :machine_adapter, prior_adapter)
      Application.put_env(:gbrain, :openclaw_pairing_module, prior_pairing)
    end)

    # Unique brain id per run so we don't collide with anyone else's
    # gbrain-bN container.
    harness =
      harness_fixture(org_fixture(), name: "integration-#{System.unique_integer([:positive])}")

    name = "b#{harness.id}"
    container = Docker.machine_name(name)
    volume = Docker.volume_name(name)

    on_exit(fn ->
      System.cmd("docker", ["rm", "-f", container], stderr_to_stdout: true)
      System.cmd("docker", ["volume", "rm", "-f", volume], stderr_to_stdout: true)
    end)

    {:ok, harness: harness, name: name, container: container, volume: volume}
  end

  @tag timeout: 180_000
  test "fresh brain pairs with mothership over WS and round-trips skills.status",
       %{harness: harness, name: name} do
    auth_token = Credential.generate_token()

    {:ok, %Credential{}} =
      %{harness_id: harness.id, auth_token: auth_token}
      |> Credential.create_changeset()
      |> GBrain.Repo.insert()

    {:ok, %{id: _vol_id}} = Docker.create_volume(name)

    {:ok, %{id: external_id, endpoint: %{host: host, port: port}}} =
      Docker.create_machine(name,
        env: [
          {"BRAIN_ID", Integer.to_string(harness.id)},
          {"GATEWAY_AUTH_TOKEN", auth_token}
        ]
      )

    endpoint_url = "ws://#{host}:#{port}"

    {:ok, %Machine{} = _machine} =
      %{harness_id: harness.id, adapter: :docker, status: :running, external_id: external_id}
      |> Machine.create_changeset()
      |> GBrain.Repo.insert()
      |> elem(1)
      |> Machine.endpoint_url_changeset(endpoint_url)
      |> GBrain.Repo.update()

    # The real pairing flow: wait for gateway readiness, dial ws, get
    # PAIRING_REQUIRED, approve via in-container exec, retry, succeed.
    assert :ok = Pairing.ensure_paired(harness, timeout_ms: 120_000)

    # Now we're paired — a real method call should round-trip cleanly.
    # `skills.status` is `operator.read`, returns the brain's skill
    # inventory.
    assert {:ok, payload} =
             OpenclawGateway.call(endpoint_url, auth_token, "skills.status", %{})

    # Sanity: the response is a map with something useful in it.
    # Don't pin the exact schema — that's openclaw's contract; we just
    # want to confirm we received a real response, not a placeholder.
    assert is_map(payload)
    assert map_size(payload) > 0
  end
end
