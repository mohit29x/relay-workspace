CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
    name text PRIMARY KEY,
    expires_at bigint NOT NULL,
    count integer NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limit_expiry ON rate_limit_buckets (expires_at);

CREATE TABLE IF NOT EXISTS users (
    id uuid PRIMARY KEY,
    email text UNIQUE NOT NULL,
    name text NOT NULL,
    password_hash text NOT NULL,
    memory_enabled boolean NOT NULL DEFAULT true,
    learn_memories boolean NOT NULL DEFAULT true,
    auto_route boolean NOT NULL DEFAULT true,
    allow_fallback boolean NOT NULL DEFAULT true,
    local_models_only boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS local_models_only boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS projects (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    instructions text NOT NULL DEFAULT '',
    preferred_model text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, id)
);

CREATE TABLE IF NOT EXISTS conversations (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id uuid,
    title text NOT NULL DEFAULT 'New conversation',
    summary text NOT NULL DEFAULT '',
    summarized_through bigint NOT NULL DEFAULT 0,
    generation_id uuid,
    generation_started timestamptz,
    stop_requested boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, id),
    FOREIGN KEY (user_id, project_id) REFERENCES projects(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS conversations_recent ON conversations(user_id, updated_at DESC);
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS parent_id uuid REFERENCES conversations(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS conversations_parent ON conversations(parent_id);

CREATE TABLE IF NOT EXISTS messages (
    id uuid PRIMARY KEY,
    sequence bigint GENERATED ALWAYS AS IDENTITY,
    conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('user', 'assistant')),
    content text NOT NULL,
    provider text,
    model text,
    sources jsonb NOT NULL DEFAULT '[]'::jsonb,
    status text NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'stopped', 'interrupted')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(conversation_id, sequence);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS timing jsonb;

CREATE TABLE IF NOT EXISTS browser_generations (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    model text NOT NULL DEFAULT 'Gemma 3 270M',
    input_tokens integer,
    sources jsonb NOT NULL DEFAULT '[]'::jsonb,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'complete', 'stopped', 'interrupted'))
);
ALTER TABLE browser_generations ADD COLUMN IF NOT EXISTS model text NOT NULL DEFAULT 'Gemma 3 270M';
ALTER TABLE browser_generations ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'Browser AI';
CREATE INDEX IF NOT EXISTS browser_generations_conversation ON browser_generations(conversation_id);
CREATE INDEX IF NOT EXISTS browser_generations_user_message ON browser_generations(user_message_id);

CREATE TABLE IF NOT EXISTS pc_links (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code_hash text UNIQUE,
    code_expires timestamptz,
    token_hash text UNIQUE,
    seen_at timestamptz,
    models jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE TABLE IF NOT EXISTS pc_jobs (
    id uuid PRIMARY KEY REFERENCES browser_generations(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES pc_links(user_id) ON DELETE CASCADE,
    payload bytea,
    response bytea,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '3 minutes'
);
CREATE INDEX IF NOT EXISTS pc_jobs_owner ON pc_jobs(user_id, expires_at);

CREATE TABLE IF NOT EXISTS providers (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('openai', 'anthropic', 'gemini', 'ollama')),
    name text NOT NULL,
    secret text,
    enabled boolean NOT NULL DEFAULT true,
    priority integer NOT NULL,
    requests_per_minute integer NOT NULL DEFAULT 0,
    models jsonb NOT NULL,
    availability text NOT NULL DEFAULT 'unchecked',
    failures integer NOT NULL DEFAULT 0,
    unavailable_until timestamptz,
    last_checked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS providers_user ON providers(user_id, priority);

CREATE TABLE IF NOT EXISTS ai_websites (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    url text NOT NULL,
    UNIQUE (user_id, url)
);

CREATE TABLE IF NOT EXISTS prompt_templates (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title text NOT NULL,
    content text NOT NULL
);
CREATE INDEX IF NOT EXISTS prompt_templates_owner ON prompt_templates(user_id);

CREATE TABLE IF NOT EXISTS memories (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id uuid,
    source_message_id uuid REFERENCES messages(id) ON DELETE CASCADE,
    title text NOT NULL,
    content text NOT NULL,
    category text NOT NULL CHECK (category IN ('preference', 'fact', 'instruction', 'decision')),
    embedding vector(384),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (user_id, project_id) REFERENCES projects(user_id, id) ON DELETE CASCADE,
    UNIQUE (source_message_id)
);
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'memories'::regclass AND attname = 'embedding' AND attnotnull
    ) THEN
        ALTER TABLE memories ALTER COLUMN embedding DROP NOT NULL;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS memories_scope ON memories(user_id, project_id);
CREATE INDEX IF NOT EXISTS memories_embedding ON memories USING hnsw (embedding vector_cosine_ops) WHERE embedding IS NOT NULL;

CREATE TABLE IF NOT EXISTS documents (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id uuid,
    conversation_id uuid,
    filename text NOT NULL,
    size_bytes integer NOT NULL,
    chunk_count integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (user_id, project_id) REFERENCES projects(user_id, id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS documents_scope ON documents(user_id, project_id, conversation_id);

CREATE TABLE IF NOT EXISTS document_chunks (
    document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    position integer NOT NULL,
    body text NOT NULL,
    embedding vector(384) NOT NULL,
    PRIMARY KEY (document_id, position)
);
CREATE INDEX IF NOT EXISTS document_chunks_embedding ON document_chunks USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS message_documents (
    message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id, document_id)
);

CREATE TABLE IF NOT EXISTS usage_events (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
    provider_id uuid REFERENCES providers(id) ON DELETE SET NULL,
    provider text NOT NULL,
    model text NOT NULL,
    status text NOT NULL CHECK (status IN ('complete', 'stopped', 'error', 'interrupted')),
    latency_ms integer NOT NULL,
    input_tokens integer NOT NULL,
    output_tokens integer NOT NULL,
    tokens_estimated boolean NOT NULL,
    estimated_cost double precision,
    fallback boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_user ON usage_events(user_id, created_at DESC);
