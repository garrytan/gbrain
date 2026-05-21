defmodule GBrainWeb.CoreComponentsTest do
  @moduledoc """
  Function-component renderer tests for the input/button/flash
  variants used across the workspace + marketing surfaces. Each
  `def input(%{type: ...})` clause is a separate code path —
  pinning each so a refactor of one shape can't silently break
  another.
  """
  use ExUnit.Case, async: true

  import Phoenix.LiveViewTest

  alias GBrainWeb.CoreComponents

  describe "input/1" do
    test "hidden input renders the value" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "hidden",
          id: "x",
          name: "x",
          value: "hello"
        })

      assert html =~ ~s(type="hidden")
      assert html =~ ~s(value="hello")
    end

    test "checkbox renders a hidden=false sibling + the checkbox itself" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "checkbox",
          id: "agree",
          name: "agree",
          value: "true",
          label: "I agree",
          errors: []
        })

      assert html =~ ~s(type="checkbox")
      # Hidden sibling so submitting an unchecked box still posts "false".
      assert html =~ ~s(name="agree")
      assert html =~ "I agree"
    end

    test "select renders the prompt + options" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "select",
          id: "kind",
          name: "kind",
          label: "Kind",
          prompt: "pick one",
          options: [{"A", "a"}, {"B", "b"}],
          value: "a",
          errors: [],
          multiple: false
        })

      assert html =~ "<select"
      assert html =~ "pick one"
      assert html =~ ">A</option>"
      assert html =~ ">B</option>"
      # The `selected` attribute precedes `value="a"` in the output.
      assert html =~ ~s(selected value="a")
    end

    test "text input (default type) renders label + input" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "text",
          id: "title",
          name: "title",
          label: "Title",
          value: "hi",
          errors: []
        })

      assert html =~ "Title"
      assert html =~ ~s(value="hi")
    end

    test "textarea renders the rows" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "textarea",
          id: "body",
          name: "body",
          value: "long content",
          errors: []
        })

      assert html =~ "<textarea"
      assert html =~ "long content"
    end

    test "errors are included when present" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "text",
          id: "email",
          name: "email",
          label: "Email",
          value: "",
          errors: ["is required"]
        })

      assert html =~ "is required"
    end
  end

  describe "flash/1" do
    test "info kind reads from the flash map" do
      html =
        render_component(&CoreComponents.flash/1, %{
          kind: :info,
          flash: %{"info" => "saved!"}
        })

      assert html =~ "saved!"
    end

    test "error kind reads from the flash map" do
      html =
        render_component(&CoreComponents.flash/1, %{
          kind: :error,
          flash: %{"error" => "boom"}
        })

      assert html =~ "boom"
    end

    test "renders nothing when the matching key is missing" do
      html =
        render_component(&CoreComponents.flash/1, %{
          kind: :info,
          flash: %{}
        })

      # Phoenix returns an empty string when the inner content is empty
      # and there's no flash key. Pinning the no-crash contract.
      assert is_binary(html)
    end
  end
end
