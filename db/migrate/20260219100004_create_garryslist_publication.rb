# Creates the "Garry's List" publication record and links existing
# blog_post ContentSources to it so they appear in the news bias dashboard.
class CreateGarryslistPublication < ActiveRecord::Migration[8.0]
  def up
    pub = Publication.find_or_create_by!(slug: "garryslist") do |p|
      p.name = "Garry's List"
      p.root_url = "https://garryslist.org/posts"
      p.source_type = "blog_post"
      p.active = true
    end

    linked = ContentSource.where(source_type: "blog_post", publication_id: nil)
      .update_all(publication_id: pub.id)

    say "Created publication '#{pub.name}' (id: #{pub.id}), linked #{linked} blog posts"
  end

  def down
    pub = Publication.find_by(slug: "garryslist")
    return unless pub

    ContentSource.where(publication_id: pub.id).update_all(publication_id: nil)
    ArticleAnalysis.where(publication_id: pub.id).update_all(publication_id: nil)
    pub.destroy
  end
end
