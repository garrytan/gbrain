xml.instruct! :xml, version: "1.0", encoding: "UTF-8"
xml.rss version: "2.0", "xmlns:atom" => "http://www.w3.org/2005/Atom" do
  xml.channel do
    xml.title "Garry's List"
    xml.description "Civic engagement for the Bay Area and California"
    xml.link root_url
    xml.language "en-us"
    xml.lastBuildDate @posts.first&.updated_at&.to_fs(:rfc822)
    xml.tag! "atom:link", href: feed_posts_url(format: :rss), rel: "self", type: "application/rss+xml"

    @posts.each do |post|
      xml.item do
        xml.title post.title
        xml.link post_url(post)
        xml.description post.tldr || post.subtitle
        xml.pubDate (post.display_date || post.created_at).to_fs(:rfc822)
        xml.guid post_url(post), isPermaLink: "true"
        xml.author post.author&.name
      end
    end
  end
end
