defmodule GBrainWeb.Workspace.HarnessSidebar.Components do
  @moduledoc """
  Harness-specific wrapper around `SubjectSidebar.Components`. Builds
  the harness's grouped nav config — Chats (multi-chat list + "+ New
  chat") and Brain (Lately/People/Records/Timeline/Search) — plus
  the bare Schedule and Settings entries below. The visual + a11y +
  mobile-menu machinery lives in `SubjectSidebar`.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  alias GBrain.Harnesses.Chats
  alias GBrainWeb.Workspace.SubjectSidebar.Components, as: SubjectSidebar

  attr :user, :map, required: true
  attr :harness, :map, required: true
  attr :status, :atom, required: true

  attr :section, :any,
    required: true,
    doc:
      "current page section — atom like :lately for Brain pages or `{:chat, chat_id}` for an open chat"

  def sidebar(assigns) do
    assigns = assign(assigns, :nav, nav_for(assigns))

    ~H"""
    <SubjectSidebar.sidebar
      user={@user}
      subject={@harness}
      back_path={~p"/workspace"}
      back_title="Back to all agents"
      status={@status}
      section={@section}
      nav={@nav}
      menu_id_prefix="brain"
    />
    """
  end

  attr :user, :map, required: true
  attr :harness, :map, required: true
  attr :status, :atom, required: true
  attr :section, :any, required: true

  def mobile_brain_topbar(assigns) do
    assigns = assign(assigns, :nav, nav_for(assigns))

    ~H"""
    <SubjectSidebar.mobile_topbar
      user={@user}
      subject={@harness}
      back_path={~p"/workspace"}
      back_title="Back to all agents"
      status={@status}
      section={@section}
      nav={@nav}
      menu_id_prefix="brain"
      menu_aria_label="Agent navigation"
    />
    """
  end

  defp nav_for(%{harness: harness, user: user}) do
    nav = [
      %{label: "Chats", items: chat_items(harness)},
      %{label: "Brain", items: brain_items(harness)},
      %{
        section: :schedule,
        label: "Schedule",
        navigate: ~p"/workspace/harnesses/#{harness.id}/schedule"
      },
      %{
        section: :skills,
        label: "Skills",
        navigate: ~p"/workspace/harnesses/#{harness.id}/skills"
      }
    ]

    if show_settings?(user, harness) do
      nav ++
        [
          %{
            section: :settings,
            label: "Settings",
            navigate: ~p"/workspace/harnesses/#{harness.id}/settings"
          }
        ]
    else
      nav
    end
  end

  defp chat_items(harness) do
    existing =
      harness
      |> Chats.list()
      |> Enum.map(fn chat ->
        %{
          section: {:chat, chat.id},
          label: chat_label(chat),
          navigate: ~p"/workspace/harnesses/#{harness.id}/chats/#{chat.id}"
        }
      end)

    # New chat goes at the *end* of the list — that's where a user
    # who's scanning their threads finishes reading, and it reads
    # like the natural "what's next" affordance. Rendered with the
    # :muted variant so it's clearly an action, not a chat thread.
    new_chat = %{
      section: :new_chat,
      label: "+ New chat",
      navigate: ~p"/workspace/harnesses/#{harness.id}/chats/new",
      variant: :muted
    }

    existing ++ [new_chat]
  end

  defp chat_label(%{name: name}) when is_binary(name) and name != "", do: name
  defp chat_label(_chat), do: "New chat"

  defp brain_items(harness) do
    [
      %{
        section: :lately,
        label: "Lately",
        navigate: ~p"/workspace/harnesses/#{harness.id}/lately"
      },
      %{
        section: :people,
        label: "People",
        navigate: ~p"/workspace/harnesses/#{harness.id}/people"
      },
      %{
        section: :records,
        label: "Records",
        navigate: ~p"/workspace/harnesses/#{harness.id}/records"
      },
      %{
        section: :timeline,
        label: "Timeline",
        navigate: ~p"/workspace/harnesses/#{harness.id}/timeline"
      },
      %{
        section: :search,
        label: "Search",
        navigate: ~p"/workspace/harnesses/#{harness.id}/search"
      }
    ]
  end

  # Settings is admin-only because the only thing on the page right now
  # is the destruction Danger Zone. When member-safe settings land
  # (notification prefs, display options), this gate moves into the
  # Settings page itself and the link shows for everyone.
  defp show_settings?(user, %{org_id: org_id}) when not is_nil(user) do
    case GBrain.Orgs.get(org_id) do
      %GBrain.Orgs.Org{} = org -> GBrain.Orgs.admin?(org, user)
      _ -> false
    end
  end

  defp show_settings?(_, _), do: false
end
