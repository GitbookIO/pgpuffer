-- Local setup. Preinstall pgvector so migrations can run as the application role.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE ROLE pgpuffer LOGIN PASSWORD 'pgpuffer';
GRANT CREATE ON DATABASE pgpuffer TO pgpuffer;
