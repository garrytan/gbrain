Quickstart for giving yourself admin dash access

**Locally ->**
Once running on localhost:3000; log in via email (not google oauth) with admin@garryslist.org; using the email link (not password)
This should allow you to log in to admin locally

**Staging admin access ->**

Website -> https://garryslist-staging.fly.dev

1 - SSH into staging (ask claude)

2 - Find your account (in this case; it took me two searches)

```
user = User.find_by(email_address: "jamison@garryslist.org")
=> nil
```

```
User.where("email_address ILIKE ?", "%jamison%").pluck(:id, :email_address)
=> [[59, "jamisonmercurio@gmail.com"], [2607, "jamison@garryslist.org"]]
```

3 - Give yourself admin access:

```
User.find(2607).update!(admin: true)
=> true
```

**Production admin access ->**

1 - SSH into the production server console ->

```
fly ssh console
```

```
bin/rails console
```

2 - Find your account (in this case; it took me two searches)

```
user = User.find_by(email_address: "jamison@garryslist.org")
=> nil
```

```
User.where("email_address ILIKE ?", "%jamison%").pluck(:id, :email_address)
=> [[59, "jamisonmercurio@gmail.com"], [2607, "jamison@garryslist.org"]]
```

3 - Give yourself admin access:

```
User.find(2607).update!(admin: true)
=> true
```
