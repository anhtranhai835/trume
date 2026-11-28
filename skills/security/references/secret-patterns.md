# Hardcoded secrets (trume security reference)

> Part of trume · Apache-2.0 · Written for trume's `security` skill.
> Search patterns the skill uses in step 2 to find credentials committed in source; read before a secrets scan.

Run each pattern as a case-sensitive regex over tracked files. Skip `node_modules/`, build output, lockfiles, `.git/` and files under `test/`, `fixtures/` or `examples/` unless the user asks for them.

## 1. Fixed-format keys (few false positives)

A hit here is almost always real. Rate a live-looking value `CRITICAL`.

```text
# AWS access key ID (ASIA = temporary key; look nearby for the secret key)
\b(AKIA|ASIA)[0-9A-Z]{16}\b
# GitHub personal, OAuth, server and refresh tokens
\bgh[opsur]_[A-Za-z0-9]{36,}\b
# GitHub fine-grained token
\bgithub_pat_[A-Za-z0-9_]{60,}\b
# GitLab token
\bglpat-[A-Za-z0-9_-]{20,}\b
# Stripe live key (a _test_ key is LOW)
\b(sk|rk)_live_[A-Za-z0-9]{20,}\b
# Slack token and webhook
\bxox[abposr]-[A-Za-z0-9-]{10,}\b
https://hooks\.slack\.com/services/[A-Za-z0-9/]+
# Google API key
\bAIza[0-9A-Za-z_-]{35}\b
# Anthropic key, then OpenAI-style keys (several AI providers share sk-)
\bsk-ant-[A-Za-z0-9_-]{20,}\b
\bsk-(proj-)?[A-Za-z0-9_-]{20,}\b
# npm token
\bnpm_[A-Za-z0-9]{36}\b
# SendGrid key
\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b
# Twilio API key (hex can collide: confirm by context)
\bSK[0-9a-f]{32}\b
# Signed JSON Web Token (usually a copied session)
\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+
```

## 2. Key material and connection strings

```text
# Private key block and PuTTY key
-----BEGIN ([A-Z]+ )?PRIVATE KEY-----
PuTTY-User-Key-File-
# Database or broker URL with a password
\b(postgres(ql)?|mysql|mongodb(\+srv)?|redis|amqp)://[^:/\s]+:[^@/\s]+@
# Basic auth inside any URL
https?://[^:/\s]+:[^@/\s]+@
```

## 3. Suspicious assignments (needs judgement)

These match names, not formats, so check every hit by hand.

```text
(?i)\b(password|passwd|pwd|secret|client_secret|api_?key|access_?key|auth_?token|private_?key)\b\s*[:=]\s*["'][^"'\s]{8,}["']
```

Drop a hit when the value is:

- a placeholder: `changeme`, `YOUR_API_KEY`, `xxx…`, `<token>`, `${VAR}`, `example`;
- read from the environment or a secret store (`process.env`, `os.environ`, `System.getenv`, a vault client);
- inside a test fixture with obviously fake data.

## 4. Files that should never be tracked

Check with `git ls-files` and report each tracked match as `HIGH`:

```text
.env  .env.*  (except .env.example and .env.sample)
*.pem  *.key  *.p12  *.pfx  id_rsa  id_ed25519
credentials.json  service-account*.json  *.keystore
```

Also confirm `.gitignore` lists `.env*`.

## Reporting

Never print a full secret. Show the first 4 and last 2 characters (`AKIA…7Q`), the file and line, and tell the user to revoke and rotate it: removing it from the latest commit does not remove it from Git history.
