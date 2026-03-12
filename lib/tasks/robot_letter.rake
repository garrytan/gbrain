# frozen_string_literal: true

# Robot Letter rake tasks — CLI for dev email interaction.
# Business logic lives in lib/robot_letter.rb (tested, DRY).
# These tasks are thin orchestration only.

namespace :robot_letter do
  desc "List recent outbound emails"
  task outbox: :environment do
    emails = RobotLetter.list_outbound(limit: 20)
    if emails.empty?
      puts "No emails. Send one via ActionMailer to see it here."
    else
      puts format("%-20s %-10s %-30s %s", "ID", "Time", "To", "Subject")
      puts "-" * 90
      emails.each do |email|
        time = Time.parse(email[:sent_at]).strftime("%H:%M:%S") rescue email[:sent_at]
        to = Array(email[:to]).first.to_s.truncate(28)
        puts format("%-20s %-10s %-30s %s", email[:id], time, to, email[:subject])
      end
    end
  end

  desc "Show a specific outbound email by ID"
  task :show, [:id] => :environment do |_t, args|
    email = RobotLetter.find_outbound(args[:id])
    if email.nil?
      puts "Email not found: #{args[:id]}"
    else
      puts JSON.pretty_generate(email)
    end
  end

  desc "Simulate receiving an inbound email"
  task :receive, [:from, :to, :subject, :body] => :environment do |_t, args|
    email_id = RobotLetter.simulate_inbound(
      from: args[:from],
      to: args[:to].presence,
      subject: args[:subject] || "Simulated inbound",
      body: args[:body] || "Test reply body"
    )
    puts "Inbound email stored and webhook POSTed: #{email_id}"
  end

  desc "Reply to the Nth most recent outbound email (0 = most recent)"
  task :reply, [:index, :body] => :environment do |_t, args|
    index = (args[:index] || "0").to_i
    body = args[:body] || "Simulated reply from Robot Letter"

    emails = RobotLetter.list_outbound(limit: index + 1)
    email = emails[index]
    if email.nil?
      puts "No outbound email at index #{index}. Run `bin/rails robot_letter:outbox` to see available emails."
      next
    end

    reply_to = Array(email[:reply_to]).first
    to_address = Array(email[:to]).first

    puts "Replying to: #{email[:subject]}"
    puts "  From: #{to_address} (original recipient)"
    puts "  To: #{reply_to} (reply-to address)"

    email_id = RobotLetter.simulate_inbound(
      from: to_address,
      to: reply_to,
      subject: "Re: #{email[:subject]}",
      body: body
    )
    puts "Inbound email stored and webhook POSTed: #{email_id}"
  end

  desc "Clear all Robot Letter emails"
  task clear: :environment do
    RobotLetter.clear!
    puts "Robot Letter mailbox cleared."
  end
end
