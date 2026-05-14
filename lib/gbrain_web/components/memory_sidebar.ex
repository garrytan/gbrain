defmodule GBrainWeb.Workspace.MemorySidebar.Components do
  @moduledoc """
  Memory-specific wrapper around `SubjectSidebar.Components`. Builds
  the brain's nav config (Pages / Access / Settings) and passes
  through to the shared shell. The visual + a11y + mobile-menu
  machinery lives in `SubjectSidebar`.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  alias GBrainWeb.Workspace.SubjectSidebar.Components, as: SubjectSidebar

  attr :user, :map, required: true
  attr :memory, :map, required: true
  attr :status, :atom, required: true

  attr :section, :atom,
    required: true,
    doc:
      "current page — :notes | :search | :connections | :settings (legacy atoms preserved internally; UI labels are Pages / Access / Settings)"

  def sidebar(assigns) do
    assigns = assign(assigns, :nav, nav_for(assigns))

    ~H"""
    <SubjectSidebar.sidebar
      user={@user}
      subject={@memory}
      back_path={~p"/workspace"}
      back_title="Back to all brains"
      status={@status}
      section={@section}
      nav={@nav}
      menu_id_prefix="memory"
    />
    """
  end

  attr :user, :map, required: true
  attr :memory, :map, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true

  def mobile_brain_topbar(assigns) do
    assigns = assign(assigns, :nav, nav_for(assigns))

    ~H"""
    <SubjectSidebar.mobile_topbar
      user={@user}
      subject={@memory}
      back_path={~p"/workspace"}
      back_title="Back to all brains"
      status={@status}
      section={@section}
      nav={@nav}
      menu_id_prefix="memory"
      menu_aria_label="Brain navigation"
    />
    """
  end

  defp nav_for(%{memory: memory, user: user}) do
    base = [
      %{section: :lately, label: "Lately", navigate: ~p"/workspace/brains/#{memory.id}"},
      %{section: :people, label: "People", navigate: ~p"/workspace/brains/#{memory.id}/people"},
      %{
        section: :records,
        label: "Records",
        navigate: ~p"/workspace/brains/#{memory.id}/records"
      },
      %{
        section: :timeline,
        label: "Timeline",
        navigate: ~p"/workspace/brains/#{memory.id}/timeline"
      },
      %{
        section: :connections,
        label: "Access",
        navigate: ~p"/workspace/brains/#{memory.id}/access"
      }
    ]

    if show_settings?(user, memory) do
      base ++
        [
          %{
            section: :settings,
            label: "Settings",
            navigate: ~p"/workspace/brains/#{memory.id}/settings"
          }
        ]
    else
      base
    end
  end

  # Same admin gate as the harness sidebar — Settings holds the destroy
  # Danger Zone today and member-only access would let anyone trigger it.
  defp show_settings?(user, %{org_id: org_id}) when not is_nil(user) do
    case GBrain.Orgs.get(org_id) do
      %GBrain.Orgs.Org{} = org -> GBrain.Orgs.admin?(org, user)
      _ -> false
    end
  end

  defp show_settings?(_, _), do: false
end
