defmodule GBrainWeb.Auth.EmailHTMLTest do
  @moduledoc """
  Each reason_message clause is a copy decision the magic-link
  invalid page surfaces verbatim — pin them.
  """

  use ExUnit.Case, async: true

  alias GBrainWeb.Auth.EmailHTML

  test "expired → 15-minute hint" do
    assert EmailHTML.reason_message("expired") =~ "15 minutes"
  end

  test "consumed → 'work once' hint" do
    assert EmailHTML.reason_message("consumed") =~ "work once"
  end

  test "anything else → generic 'mistyped' fallback" do
    assert EmailHTML.reason_message("unknown") =~ "mistyped"
    assert EmailHTML.reason_message(nil) =~ "mistyped"
  end
end
