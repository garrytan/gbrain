defmodule GBrain.Harnesses.OpenClaw.PairingIntegrationTest do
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

  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine
  alias GBrain.Infra.Adapters.Docker
  alias GBrain.Harnesses.OpenClaw.{Credential, Pairing}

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
    prior_adapter = Application.get_env(:gbrain, :machine_adapter)
    prior_pairing = Application.get_env(:gbrain, :openclaw_pairing_module)

    Application.put_env(:gbrain, :machine_adapter, Docker)
    Application.put_env(:gbrain, :openclaw_pairing_module, Pairing)

    on_exit(fn ->
      Application.put_env(:gbrain, :machine_adapter, prior_adapter)
      Application.put_env(:gbrain, :openclaw_pairing_module, prior_pairing)
    end)

    harness =
      harness_fixture(org_fixture(), name: "integration-#{System.unique_integer([:positive])}")

    {:ok, machine} =
      %{adapter: :docker, status: :pending}
      |> Machine.create_changeset()
      |> GBrain.Repo.insert()

    {:ok, harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> GBrain.Repo.update()

    name = "gbrain-machine-#{machine.id}"
    container = Docker.machine_name(name)
    volume = Docker.volume_name(name)

    on_exit(fn ->
      System.cmd("docker", ["rm", "-f", container], stderr_to_stdout: true)
      System.cmd("docker", ["volume", "rm", "-f", volume], stderr_to_stdout: true)
    end)

    {:ok, harness: harness, machine: machine, name: name, container: container, volume: volume}
  end

  @tag timeout: 180_000
  test "fresh brain pairs with mothership over WS and round-trips skills.status",
       %{harness: harness, machine: machine, name: name} do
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

    {:ok, machine} =
      machine
      |> Machine.transition_changeset(:provisioning)
      |> GBrain.Repo.update()

    {:ok, machine} =
      machine
      |> Machine.transition_changeset(:running)
      |> GBrain.Repo.update()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset(external_id)
      |> GBrain.Repo.update()

    {:ok, _machine} =
      machine
      |> Machine.endpoint_url_changeset(endpoint_url)
      |> GBrain.Repo.update()

    # The real pairing flow: wait for gateway readiness, dial ws, get
    # PAIRING_REQUIRED, approve via in-container exec, retry, succeed.
    assert :ok = Pairing.ensure_paired(harness, timeout_ms: 120_000)

    # Now we're paired — a real method call should round-trip cleanly.
    assert {:ok, payload} =
             OpenclawGateway.call(endpoint_url, auth_token, "skills.status", %{})

    assert is_map(payload)
    assert map_size(payload) > 0
  end
end
