defmodule GStack.Application do
  # See https://hexdocs.pm/elixir/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application
  use Boundary, top_level?: true, deps: [GStack, GStackWeb]

  @impl true
  def start(_type, _args) do
    children = [
      GStackWeb.Telemetry,
      GStack.Repo,
      GStack.Vault,
      {DNSCluster, query: Application.get_env(:gstack, :dns_cluster_query) || :ignore},
      {Phoenix.PubSub, name: GStack.PubSub},
      {Task.Supervisor, name: GStack.ChatTaskSupervisor},
      {Task.Supervisor, name: GStack.Brains.LogStreamerSupervisor},
      GStack.OpenClaw.PendingRegistry,
      GStack.RateLimit,
      {Oban, Application.fetch_env!(:gstack, Oban)},
      GStackWeb.Endpoint
    ]

    # See https://hexdocs.pm/elixir/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: GStack.Supervisor]
    Supervisor.start_link(children, opts)
  end

  # Tell Phoenix to update the endpoint configuration
  # whenever the application is updated.
  @impl true
  def config_change(changed, _new, removed) do
    GStackWeb.Endpoint.config_change(changed, removed)
    :ok
  end
end
