defmodule OpenclawGateway.MixProject do
  use Mix.Project

  @version "0.1.0"

  def project do
    [
      app: :openclaw_gateway,
      version: @version,
      elixir: "~> 1.16",
      start_permanent: Mix.env() == :prod,
      deps: deps(),
      description: description(),
      package: package(),
      source_url: "https://github.com/overtonxyz/gbrain/tree/main/packages/openclaw_gateway",
      docs: [main: "OpenclawGateway"]
    ]
  end

  def application do
    [extra_applications: [:logger, :crypto, :public_key, :inets]]
  end

  defp deps do
    [
      {:gun, "~> 2.1"},
      {:jason, "~> 1.4"}
    ]
  end

  defp description do
    """
    Elixir client for OpenClaw's gateway WebSocket protocol (v3).
    Speaks the same JSONRPC dialect the OpenClaw CLI does — handshake,
    method dispatch, two-step (accepted-then-final) responses for the
    `agent` method — without going through the CLI itself. Pin one
    place when the protocol moves; everything that calls into a brain
    routes through here.
    """
  end

  defp package do
    [
      name: "openclaw_gateway",
      licenses: ["Apache-2.0"],
      links: %{
        "OpenClaw" => "https://openclaw.ai",
        "GitHub" => "https://github.com/overtonxyz/gbrain"
      },
      files: ~w(lib mix.exs README.md)
    ]
  end
end
