defmodule Sitepress.MixProject do
  use Mix.Project

  @version "0.1.0"

  def project do
    [
      app: :sitepress,
      version: @version,
      elixir: "~> 1.16",
      start_permanent: Mix.env() == :prod,
      deps: deps(),
      description: description(),
      package: package(),
      source_url: "https://github.com/overtonxyz/gbrain/tree/main/packages/sitepress",
      docs: [main: "Sitepress"]
    ]
  end

  def application do
    [extra_applications: [:logger]]
  end

  defp deps do
    [
      {:earmark, "~> 1.4"},
      {:mime, "~> 2.0"},
      {:ex_doc, "~> 0.34", only: :dev, runtime: false}
    ]
  end

  defp description do
    """
    Folder-of-files → navigable site, for Elixir/Phoenix/Plug.

    Each `use Sitepress.Site, root: "priv/content/foo"` compiles a
    directory of markdown + binary assets into a struct-backed
    inventory with `pages/0`, `get/1`, `children/1`, `siblings/1`,
    `parent/1`. Markdown gets frontmatter parsed + body rendered to
    HTML at compile time via Earmark; binary assets pass through with
    a `MIME.from_path/1`-detected content type. Compile-time only —
    no runtime filesystem traversal. `@external_resource` ties recompiles
    to file edits.

    Loose inspiration from Sitepress for Ruby (https://sitepress.cc/),
    but native to Elixir: macros, structs, compile-time inventory,
    plug-friendly. See the README for the roadmap.
    """
  end

  defp package do
    [
      licenses: ["MIT"],
      links: %{
        "GitHub" => "https://github.com/overtonxyz/gbrain/tree/main/packages/sitepress"
      },
      maintainers: ["Brad Gessler"]
    ]
  end
end
