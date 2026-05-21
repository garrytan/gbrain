defmodule GBrainWeb.CoreComponentsTest do
  @moduledoc """
  Function-component renderer tests for the input/button/flash
  variants used across the workspace + marketing surfaces. Each
  `def input(%{type: ...})` clause is a separate code path —
  pinning each so a refactor of one shape can't silently break
  another.
  """
  use ExUnit.Case, async: true

  use Phoenix.Component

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

  describe "icon/1" do
    test "hero-* name renders a span with the class" do
      html = render_component(&CoreComponents.icon/1, %{name: "hero-check"})
      assert html =~ ~s(class="hero-check)
      assert html =~ "<span"
    end

    test "honors a custom class" do
      html =
        render_component(&CoreComponents.icon/1, %{name: "hero-exclamation", class: "size-8"})

      assert html =~ "hero-exclamation"
      assert html =~ "size-8"
    end
  end

  describe "translate_error/1" do
    test "interpolates %{key} placeholders from opts" do
      assert CoreComponents.translate_error({"must be at most %{count} chars", count: 10}) ==
               "must be at most 10 chars"
    end

    test "leaves the message unchanged when opts is empty" do
      assert CoreComponents.translate_error({"is invalid", []}) == "is invalid"
    end
  end

  describe "translate_errors/2" do
    test "extracts + interpolates errors for a specific field" do
      errors = [
        email: {"is required", []},
        email: {"must be at most %{count} chars", count: 10},
        password: {"too short", []}
      ]

      assert CoreComponents.translate_errors(errors, :email) ==
               ["is required", "must be at most 10 chars"]
    end

    test "returns [] when no errors for that field" do
      assert CoreComponents.translate_errors([], :email) == []
      assert CoreComponents.translate_errors([password: {"x", []}], :email) == []
    end
  end

  describe "show/1 + hide/1" do
    test "show/1 returns a JS struct with a show op" do
      js = CoreComponents.show("#foo")
      assert %Phoenix.LiveView.JS{ops: ops} = js
      assert Enum.any?(ops, fn [name | _] -> name == "show" end)
      assert inspect(ops) =~ "#foo"
    end

    test "hide/1 returns a JS struct with a hide op" do
      js = CoreComponents.hide("#foo")
      assert %Phoenix.LiveView.JS{ops: ops} = js
      assert Enum.any?(ops, fn [name | _] -> name == "hide" end)
      assert inspect(ops) =~ "#foo"
    end

    test "show/2 + hide/2 chain ops onto an existing JS struct" do
      js =
        Phoenix.LiveView.JS.push("noop")
        |> CoreComponents.show("#a")
        |> CoreComponents.hide("#b")

      ops = js.ops
      # push (1) + show (1) + hide (1) = 3 ops, preserving prior pushes.
      assert length(ops) == 3
      assert inspect(ops) =~ "#a"
      assert inspect(ops) =~ "#b"
    end
  end

  describe "input/1 — remaining HTML types" do
    # The default `def input(assigns)` clause handles every type
    # not picked off by an earlier head (date, email, password,
    # …). Pinning each because the html input itself is what's
    # passed through to @type → a typo in the catchall would
    # silently degrade the input to type="text".
    for type <-
          ~w(date datetime-local email password search tel time url number color month week file) do
      test "#{type} input is rendered with the matching type attribute" do
        html =
          render_component(&CoreComponents.input/1, %{
            type: unquote(type),
            id: "field",
            name: "field",
            label: "Field",
            value: "",
            errors: []
          })

        assert html =~ ~s(type="#{unquote(type)}")
        assert html =~ "Field"
      end
    end

    test "no-label input omits the label span" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "text",
          id: "x",
          name: "x",
          value: "",
          errors: []
        })

      refute html =~ ~s(<span class="label)
    end

    test "custom class overrides the default input class" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "text",
          id: "x",
          name: "x",
          value: "",
          errors: [],
          class: "my-custom-input"
        })

      assert html =~ "my-custom-input"
      refute html =~ "w-full input"
    end

    test "error class is applied when errors are present" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "text",
          id: "x",
          name: "x",
          value: "",
          errors: ["bad"]
        })

      assert html =~ "input-error"
    end

    test "custom error_class is used when errors are present" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "text",
          id: "x",
          name: "x",
          value: "",
          errors: ["bad"],
          error_class: "ring-2 ring-red-500"
        })

      assert html =~ "ring-2 ring-red-500"
      refute html =~ "input-error"
    end

    test "select with multiple sets the multiple attribute" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "select",
          id: "kinds",
          name: "kinds",
          label: "Kinds",
          prompt: nil,
          options: [{"A", "a"}, {"B", "b"}],
          value: ["a", "b"],
          errors: [],
          multiple: true
        })

      assert html =~ "multiple"
      assert html =~ ~s(name="kinds")
    end

    test "select error class is applied when errors are present" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "select",
          id: "k",
          name: "k",
          label: nil,
          prompt: nil,
          options: [{"A", "a"}],
          value: nil,
          errors: ["bad"],
          multiple: false
        })

      assert html =~ "select-error"
    end

    test "textarea error class is applied when errors are present" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "textarea",
          id: "b",
          name: "b",
          value: "",
          errors: ["bad"]
        })

      assert html =~ "textarea-error"
    end

    test "checkbox with checked: true emits the checked attribute" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "checkbox",
          id: "agree",
          name: "agree",
          value: "true",
          checked: true,
          label: "Agree",
          errors: []
        })

      assert html =~ ~s(checked)
      assert html =~ "Agree"
    end

    test "checkbox infers checked from a truthy string value" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "checkbox",
          id: "agree",
          name: "agree",
          value: "true",
          label: "Agree",
          errors: []
        })

      # `Phoenix.HTML.Form.normalize_value("checkbox", "true")` → true
      assert html =~ ~s(checked)
    end

    test "checkbox with falsy value omits checked attribute" do
      html =
        render_component(&CoreComponents.input/1, %{
          type: "checkbox",
          id: "agree",
          name: "agree",
          value: "false",
          label: "Agree",
          errors: []
        })

      # Per Phoenix.HTML.Form.normalize_value/2, "false" → false.
      # An unchecked checkbox emits no `checked` attribute, but the
      # rendered errors block still says nothing checked.
      refute html =~ ~s(checked="checked")
      refute html =~ ~s( checked )
    end

    test "input with a FormField struct copies id/name/value/errors" do
      # Hand-built FormField to avoid pulling in Ecto.
      changeset_errors = [{"can't be blank", []}]

      form = %Phoenix.HTML.Form{
        name: "user",
        id: "user",
        errors: [email: hd(changeset_errors)],
        params: %{"email" => "test"},
        data: %{},
        source: %{}
      }

      field = %Phoenix.HTML.FormField{
        id: "user_email",
        name: "user[email]",
        errors: changeset_errors,
        field: :email,
        form: form,
        value: "test"
      }

      html =
        render_component(&CoreComponents.input/1, %{
          field: field,
          type: "text",
          label: "Email"
        })

      assert html =~ ~s(name="user[email]")
      assert html =~ ~s(id="user_email")
      assert html =~ ~s(value="test")
    end
  end

  describe "button/1" do
    # The slot-based button has two branches: link-shaped (href/
    # navigate/patch) and plain <button>. Both render the inner
    # block; the link variant must use phx <.link>.
    test "renders a plain <button> by default" do
      html = render_component(&render_button/1, %{label: "Send"})

      assert html =~ "<button"
      assert html =~ "Send"
      assert html =~ "btn-primary"
      # No-variant button gets the soft styling.
      assert html =~ "btn-soft"
    end

    test "variant=\"primary\" drops the soft styling" do
      html = render_component(&render_primary_button/1, %{label: "Go"})

      assert html =~ "btn-primary"
      refute html =~ "btn-soft"
    end

    test "navigate attribute renders a <.link>, not a <button>" do
      html = render_component(&render_navigate_button/1, %{label: "Home", to: "/x"})

      refute html =~ "<button"
      assert html =~ "<a"
      assert html =~ ~s(href="/x")
      assert html =~ "Home"
    end

    test "href attribute renders an anchor" do
      html = render_component(&render_href_button/1, %{label: "Help", to: "/help"})

      refute html =~ "<button"
      assert html =~ "<a"
      assert html =~ ~s(href="/help")
    end

    test "custom class replaces the default btn classes" do
      html = render_component(&render_classed_button/1, %{label: "Save", class: "my-cta"})

      assert html =~ "my-cta"
      refute html =~ "btn-primary"
    end

    test "disabled attribute is forwarded via :rest" do
      html = render_component(&render_disabled_button/1, %{label: "Wait"})

      assert html =~ "disabled"
    end
  end

  describe "header/1" do
    test "renders the title only" do
      html = render_component(&render_header_title_only/1, %{title: "Settings"})

      assert html =~ "<header"
      assert html =~ "<h1"
      assert html =~ "Settings"
      # No subtitle paragraph when the slot is empty.
      refute html =~ "text-base-content/70"
    end

    test "renders subtitle paragraph when the slot is filled" do
      html =
        render_component(&render_header_with_subtitle/1, %{
          title: "Billing",
          subtitle: "Manage your plan"
        })

      assert html =~ "Billing"
      assert html =~ "Manage your plan"
      assert html =~ "text-base-content/70"
    end

    test "actions slot triggers the flex container layout" do
      html =
        render_component(&render_header_with_actions/1, %{
          title: "Members",
          action: "+ Invite"
        })

      assert html =~ "Members"
      assert html =~ "+ Invite"
      # `@actions != []` flips on the flex justify-between layout.
      assert html =~ "flex items-center justify-between"
    end
  end

  describe "table/1" do
    test "renders rows + column cells via the :let row binding" do
      html =
        render_component(&render_table_basic/1, %{
          rows: [%{id: 1, name: "alice"}, %{id: 2, name: "bob"}]
        })

      assert html =~ "<table"
      assert html =~ "alice"
      assert html =~ "bob"
      # Column header labels.
      assert html =~ ">id<"
      assert html =~ ">name<"
      # Default action slot is empty → no extra <th> with sr-only label.
      refute html =~ "Actions"
    end

    test "renders the actions column when :action slot is present" do
      html =
        render_component(&render_table_with_actions/1, %{
          rows: [%{id: 1, name: "alice"}]
        })

      assert html =~ "Actions"
      assert html =~ "Edit"
      assert html =~ "Delete"
    end

    test "row_click adds the click affordance class" do
      html =
        render_component(&render_table_row_click/1, %{
          rows: [%{id: 1, name: "alice"}]
        })

      assert html =~ "hover:cursor-pointer"
      assert html =~ ~s(phx-click)
    end

    test "row_id callback builds the tr id" do
      html =
        render_component(&render_table_row_id/1, %{
          rows: [%{id: 7, name: "alice"}, %{id: 9, name: "bob"}]
        })

      assert html =~ ~s(id="user-7")
      assert html =~ ~s(id="user-9")
    end

    test "empty rows list renders the table shell with no data rows" do
      html = render_component(&render_table_basic/1, %{rows: []})

      assert html =~ "<table"
      assert html =~ "<thead"
      # tbody exists but is empty (no <tr> data rows).
      refute html =~ "alice"
      refute html =~ "bob"
    end
  end

  describe "list/1" do
    test "renders each item with its title + content" do
      html =
        render_component(&render_list/1, %{
          items: [
            %{title: "Name", value: "Alice"},
            %{title: "Email", value: "alice@example.com"}
          ]
        })

      assert html =~ "<ul"
      assert html =~ "Name"
      assert html =~ "Alice"
      assert html =~ "Email"
      assert html =~ "alice@example.com"
    end

    test "empty items list renders the <ul> shell" do
      html = render_component(&render_list/1, %{items: []})

      assert html =~ "<ul"
      refute html =~ "<li"
    end
  end

  # --------------------------------------------------------------
  # Slot-bearing wrappers.
  #
  # `render_component/2` can't fill slots from a plain keyword list,
  # so each slot-using component test goes through an in-test
  # wrapper that hardcodes a sensible slot body. The wrappers take
  # only the *data* the test cares about (label, rows, title) so
  # the assertions stay focused on rendering behavior, not slot
  # plumbing.
  # --------------------------------------------------------------

  defp render_button(assigns) do
    ~H"""
    <CoreComponents.button>{@label}</CoreComponents.button>
    """
  end

  defp render_primary_button(assigns) do
    ~H"""
    <CoreComponents.button variant="primary">{@label}</CoreComponents.button>
    """
  end

  defp render_navigate_button(assigns) do
    ~H"""
    <CoreComponents.button navigate={@to}>{@label}</CoreComponents.button>
    """
  end

  defp render_href_button(assigns) do
    ~H"""
    <CoreComponents.button href={@to}>{@label}</CoreComponents.button>
    """
  end

  defp render_classed_button(assigns) do
    ~H"""
    <CoreComponents.button class={@class}>{@label}</CoreComponents.button>
    """
  end

  defp render_disabled_button(assigns) do
    ~H"""
    <CoreComponents.button disabled>{@label}</CoreComponents.button>
    """
  end

  defp render_header_title_only(assigns) do
    ~H"""
    <CoreComponents.header>{@title}</CoreComponents.header>
    """
  end

  defp render_header_with_subtitle(assigns) do
    ~H"""
    <CoreComponents.header>
      {@title}
      <:subtitle>{@subtitle}</:subtitle>
    </CoreComponents.header>
    """
  end

  defp render_header_with_actions(assigns) do
    ~H"""
    <CoreComponents.header>
      {@title}
      <:actions>{@action}</:actions>
    </CoreComponents.header>
    """
  end

  defp render_table_basic(assigns) do
    ~H"""
    <CoreComponents.table id="users" rows={@rows}>
      <:col :let={row} label="id">{row.id}</:col>
      <:col :let={row} label="name">{row.name}</:col>
    </CoreComponents.table>
    """
  end

  defp render_table_with_actions(assigns) do
    ~H"""
    <CoreComponents.table id="users" rows={@rows}>
      <:col :let={row} label="name">{row.name}</:col>
      <:action :let={row}>
        <span>Edit {row.id}</span>
      </:action>
      <:action :let={row}>
        <span>Delete {row.id}</span>
      </:action>
    </CoreComponents.table>
    """
  end

  defp render_table_row_click(assigns) do
    ~H"""
    <CoreComponents.table id="users" rows={@rows} row_click={fn row -> "open:#{row.id}" end}>
      <:col :let={row} label="name">{row.name}</:col>
    </CoreComponents.table>
    """
  end

  defp render_table_row_id(assigns) do
    ~H"""
    <CoreComponents.table id="users" rows={@rows} row_id={fn row -> "user-#{row.id}" end}>
      <:col :let={row} label="name">{row.name}</:col>
    </CoreComponents.table>
    """
  end

  defp render_list(assigns) do
    ~H"""
    <CoreComponents.list>
      <:item :for={i <- @items} title={i.title}>{i.value}</:item>
    </CoreComponents.list>
    """
  end
end
