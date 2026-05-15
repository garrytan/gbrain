defmodule GBrainWeb.Auth.EmailHTML do
  use GBrainWeb, :html

  embed_templates "email_html/*"

  def reason_message("expired"),
    do: "It expired. Sign-in links last 15 minutes; request a new one and try again."

  def reason_message("consumed"),
    do: "It's already been used. Sign-in links work once; request a new one."

  def reason_message(_),
    do: "We couldn't find that link. It may have been mistyped — request a new one."
end
