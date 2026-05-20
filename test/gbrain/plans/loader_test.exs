defmodule GBrain.Plans.LoaderTest do
  @moduledoc """
  Unit tests for `GBrain.Plans.Loader.parse!/1` — the function that
  turns `priv/plans/<slug>/plan.md` into a plan map. Each plan
  PR runs this; broken frontmatter (missing block, wrong type,
  YAML error) should fail loudly so an operator catches it
  before the catalog compiles into the release.
  """

  use ExUnit.Case, async: true

  alias GBrain.Plans.Loader

  setup do
    base = Path.join(System.tmp_dir!(), "gbrain-plans-#{System.unique_integer([:positive])}")
    File.mkdir_p!(base)
    on_exit(fn -> File.rm_rf!(base) end)
    %{base: base}
  end

  defp write_plan!(base, slug, content) do
    dir = Path.join(base, slug)
    File.mkdir_p!(dir)
    path = Path.join(dir, "plan.md")
    File.write!(path, content)
    path
  end

  @valid """
  ---
  name: Explorer
  description: Pre-built civic research brain.
  stripe:
    lookup_key: plan_explorer_30000
    price_cents: 30000
  docker:
    image: registry.fly.io/gbrain-runtime-openclaw:abc123
  fly:
    size: shared-cpu-2x
    memory_mb: 4096
    volume_gb: 1
  inference:
    allowance_cents: 10000
  ---

  ## What this brain does

  Watches SF government meetings.
  """

  describe "parse!/1 — happy path" do
    test "returns a fully-populated plan map", %{base: base} do
      path = write_plan!(base, "explorer", @valid)
      plan = Loader.parse!(path)

      assert plan.id == "explorer"
      assert plan.name == "Explorer"
      assert plan.description == "Pre-built civic research brain."
      assert plan.stripe.lookup_key == "plan_explorer_30000"
      assert plan.stripe.price_cents == 30_000
      assert plan.stripe.price_dollars == "300"
      assert plan.docker.image == "registry.fly.io/gbrain-runtime-openclaw:abc123"
      assert plan.fly.size == "shared-cpu-2x"
      assert plan.fly.memory_mb == 4_096
      assert plan.fly.volume_gb == 1
      assert plan.inference.allowance_cents == 10_000
      assert plan.inference.customer_key == false
      assert plan.body_html =~ "Watches SF government meetings"
      assert plan.source_path == path
    end

    test "id is derived from the folder name (not from frontmatter)", %{base: base} do
      path = write_plan!(base, "savant", @valid)
      assert Loader.parse!(path).id == "savant"
    end

    test "customer_key plans set allowance_cents to nil (platform isn't paying)", %{base: base} do
      path =
        write_plan!(base, "byok", """
        ---
        name: BYOK
        stripe:
          lookup_key: plan_byok
          price_cents: 9900
        docker:
          image: img:1
        fly:
          size: shared-cpu-1x
          memory_mb: 2048
          volume_gb: 1
        inference:
          customer_key: true
        ---
        Body.
        """)

      plan = Loader.parse!(path)
      assert plan.inference.customer_key == true
      assert plan.inference.allowance_cents == nil
    end

    test "integer fields tolerated as quoted strings (yaml-y plans don't break)",
         %{base: base} do
      path =
        write_plan!(base, "stringy", """
        ---
        name: Stringy
        stripe:
          lookup_key: k
          price_cents: "30000"
        docker:
          image: img:1
        fly:
          size: shared-cpu-1x
          memory_mb: "2048"
          volume_gb: "1"
        inference:
          allowance_cents: "10000"
        ---
        Body.
        """)

      plan = Loader.parse!(path)
      assert plan.stripe.price_cents == 30_000
      assert plan.fly.memory_mb == 2_048
      assert plan.fly.volume_gb == 1
      assert plan.inference.allowance_cents == 10_000
    end

    test "empty body produces empty body_html (Earmark short-circuit)", %{base: base} do
      path =
        write_plan!(base, "no-body", """
        ---
        name: No Body
        stripe:
          lookup_key: k
          price_cents: 100
        docker: {image: img:1}
        fly:
          size: shared-cpu-1x
          memory_mb: 1024
          volume_gb: 1
        inference:
          allowance_cents: 100
        ---
        """)

      plan = Loader.parse!(path)
      assert plan.body_md == ""
      assert plan.body_html == ""
    end
  end

  describe "parse!/1 — frontmatter shape errors" do
    test "missing --- delimiters raises", %{base: base} do
      path = write_plan!(base, "x", "no frontmatter here")

      assert_raise RuntimeError, ~r/missing YAML frontmatter/, fn ->
        Loader.parse!(path)
      end
    end

    test "invalid YAML raises with the parser reason", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        this: : is : broken
        ---
        body
        """)

      assert_raise RuntimeError, ~r/invalid YAML/, fn -> Loader.parse!(path) end
    end

    test "frontmatter that decodes to a scalar (not a map) raises", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        "just a string"
        ---
        body
        """)

      assert_raise RuntimeError, ~r/frontmatter must be a YAML map/, fn ->
        Loader.parse!(path)
      end
    end
  end

  describe "parse!/1 — required block + field validation" do
    test "missing top-level `name` raises", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        stripe: {lookup_key: k, price_cents: 1}
        docker: {image: img:1}
        fly: {size: shared-cpu-1x, memory_mb: 1, volume_gb: 1}
        inference: {allowance_cents: 1}
        ---
        """)

      assert_raise RuntimeError, ~r/name expected non-empty string/, fn ->
        Loader.parse!(path)
      end
    end

    test "missing whole block raises with the block name", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        name: X
        stripe: {lookup_key: k, price_cents: 1}
        fly: {size: shared-cpu-1x, memory_mb: 1, volume_gb: 1}
        inference: {allowance_cents: 1}
        ---
        """)

      assert_raise RuntimeError, ~r/missing required block `docker:`/, fn ->
        Loader.parse!(path)
      end
    end

    test "block field present but empty/null raises with the field name", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        name: X
        stripe: {lookup_key: k, price_cents: 1}
        docker: {image: ""}
        fly: {size: shared-cpu-1x, memory_mb: 1, volume_gb: 1}
        inference: {allowance_cents: 1}
        ---
        """)

      assert_raise RuntimeError, ~r/missing required field docker\.image/, fn ->
        Loader.parse!(path)
      end
    end

    test "block typed as something other than a map raises", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        name: X
        stripe: "not a map"
        docker: {image: img:1}
        fly: {size: shared-cpu-1x, memory_mb: 1, volume_gb: 1}
        inference: {allowance_cents: 1}
        ---
        """)

      assert_raise RuntimeError, ~r/`stripe:` must be a map/, fn ->
        Loader.parse!(path)
      end
    end

    test "missing inference block raises", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        name: X
        stripe: {lookup_key: k, price_cents: 1}
        docker: {image: img:1}
        fly: {size: shared-cpu-1x, memory_mb: 1, volume_gb: 1}
        ---
        """)

      assert_raise RuntimeError, ~r/missing required `inference:` block/, fn ->
        Loader.parse!(path)
      end
    end

    test "non-customer_key plan without allowance_cents raises", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        name: X
        stripe: {lookup_key: k, price_cents: 1}
        docker: {image: img:1}
        fly: {size: shared-cpu-1x, memory_mb: 1, volume_gb: 1}
        inference: {}
        ---
        """)

      assert_raise RuntimeError, ~r/inference\.allowance_cents required/, fn ->
        Loader.parse!(path)
      end
    end

    test "non-parseable string in an integer field raises", %{base: base} do
      path =
        write_plan!(base, "x", """
        ---
        name: X
        stripe: {lookup_key: k, price_cents: "thirty thousand"}
        docker: {image: img:1}
        fly: {size: shared-cpu-1x, memory_mb: 1, volume_gb: 1}
        inference: {allowance_cents: 1}
        ---
        """)

      assert_raise RuntimeError, ~r/stripe\.price_cents expected integer/, fn ->
        Loader.parse!(path)
      end
    end
  end
end
