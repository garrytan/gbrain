defmodule GBrainWeb.MinistryChromeTest do
  @moduledoc """
  Component-level tests for the shared ministry primitives. These
  are the pieces the operator pages all hang off of — `subnav` for
  in-section switchers, `ticker_strip` + `ticker_stat` for the
  metadata bar at the top of overview / inventory / drift / etc.

  Renders are isolated component tests, no DB or LV pipeline
  involvement.
  """
  use ExUnit.Case, async: true

  import Phoenix.Component
  import Phoenix.LiveViewTest

  alias GBrainWeb.MinistryChrome

  describe "subnav/1" do
    test "renders each item as a link with the active one marked aria-current=page" do
      items = [
        %{key: :a, label: "alpha", href: "/ministry/x/a"},
        %{key: :b, label: "beta", href: "/ministry/x/b"}
      ]

      html =
        render_component(&MinistryChrome.subnav/1,
          label: "x:",
          items: items,
          active: :b,
          aria_label: "X sections"
        )

      assert html =~ "alpha"
      assert html =~ "beta"
      assert html =~ ~s(href="/ministry/x/a")
      assert html =~ ~s(href="/ministry/x/b")
      # The active link's tag carries aria-current=page; the inactive
      # one does not. Phoenix.LiveView's <.link> emits other attrs
      # (`data-phx-link`, `class`) between `href` and `aria-current`,
      # so match the start-to-`aria-current` substring per-link via
      # regex rather than the literal concatenation.
      assert Regex.match?(~r/<a[^>]+href="\/ministry\/x\/b"[^>]+aria-current="page"/, html)
      refute Regex.match?(~r/<a[^>]+href="\/ministry\/x\/a"[^>]+aria-current="page"/, html)
      assert html =~ ">x:</span>"
      assert html =~ ~s(aria-label="X sections")
    end

    test "omits the leading section label when :label is nil" do
      items = [%{key: :a, label: "alpha", href: "/a"}]

      html =
        render_component(&MinistryChrome.subnav/1,
          items: items,
          active: :a
        )

      refute html =~
               ~r/<span[^>]*uppercase[^>]*tracking-\[0\.18em\][^>]*text-base-content\/45[^>]*>/
    end
  end

  describe "machines_subnav/1" do
    test "is a thin wrapper around subnav with the machines items pre-populated" do
      html = render_component(&MinistryChrome.machines_subnav/1, active: :inventory)

      assert html =~ "cockpit"
      assert html =~ "inventory"
      assert html =~ "drift"
      assert html =~ ~s(href="/ministry/machines")
      assert html =~ ~s(href="/ministry/machines/inventory")
      assert html =~ ~s(href="/ministry/machines/drift")
      # The :inventory item is active.
      assert Regex.match?(
               ~r/<a[^>]+href="\/ministry\/machines\/inventory"[^>]+aria-current="page"/,
               html
             )
    end
  end

  describe "ticker_strip/1 + ticker_stat/1" do
    # ticker_strip's inner block is a slot, which `render_component/2`
    # can't populate via a keyword list. The slot tests use an inline
    # wrapper component to exercise the rendering.
    test "wraps its inner block in the styled container" do
      html =
        render_component(fn assigns ->
          ~H"""
          <MinistryChrome.ticker_strip aria_label="totals">
            <MinistryChrome.ticker_stat label="users" value="811" />
            <MinistryChrome.ticker_stat label="orgs" value="799" last />
          </MinistryChrome.ticker_strip>
          """
        end)

      assert html =~ "users"
      assert html =~ "811"
      assert html =~ "orgs"
      assert html =~ "799"
      assert html =~ ~s(aria-label="totals")
      # Both stats render; only the last suppresses the separator.
      # Two stats → exactly one separator visible.
      assert html |> String.split("│") |> length() == 2
    end

    test "ticker_stat renders label uppercase-tracked + value next to it" do
      html =
        render_component(&MinistryChrome.ticker_stat/1, label: "mrr", value: "$400.00")

      assert html =~ "mrr"
      assert html =~ "$400.00"
      # The default (`last: false`) means a separator IS rendered.
      assert html =~ "│"
    end

    test "ticker_stat with last: true suppresses the trailing separator" do
      html =
        render_component(&MinistryChrome.ticker_stat/1,
          label: "mrr",
          value: "$400.00",
          last: true
        )

      refute html =~ "│"
    end
  end
end
