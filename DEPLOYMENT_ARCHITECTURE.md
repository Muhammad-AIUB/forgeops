# ForgeOps - Deployment Architecture

> **Note (2026-12-04):** this is the original single-server draft behind ADR-013/015/016. It is kept because those ADRs are still recorded, but the owner's current direction (Vercel-first, no VPS, $0) is evaluated in [docs/DEPLOYMENT_ARCHITECTURE.md](docs/DEPLOYMENT_ARCHITECTURE.md). Neither is an accepted production design yet.

## 1. Deployment Strategy
- Deployment Model: Self-hosted
- Infrastructure: Single VPS / Server
- Containerization: Docker
- Container Orchestration: Docker Compose
- Initial Deployment: Single-server deployment
- API and Worker: Separate containers
- Scalability: Designed for future horizontal scaling

Kubernetes is intentionally excluded from the MVP to avoid unnecessary operational complexity.

## 2. Container Architecture

## 3. Service Responsibilities

## 4. Networking

- Use a dedicated Docker internal network for application services.
- API, Worker, Temporal, and PostgreSQL communicate privately.
- Only the Reverse Proxy exposes public HTTP/HTTPS ports.
- Database and Temporal ports must not be publicly exposed.
- Services communicate using Docker Compose service names.
- Apply least-privilege network exposure.

## 5. Persistent Storage
- Use Docker named volumes for persistent database storage.
- ForgeOps application data must survive container recreation.
- Temporal persistence data must use dedicated persistent storage.
- Database storage must not depend on container writable layers.
- Logs should be collected through the application logging pipeline.
- Persistent volumes must be included in the backup strategy.

## 6. Secrets Management

## 7. Health Checks & Restart Policies

## 8. Backup & Recovery

## 9. Security Considerations

> Note (2026-12-04): Worker Runtime isolation requirements from the ADR-021 security assessment (dedicated OS user or container, egress filtering, TLS on a private network, one instance) are listed in `docs/security/ADR-021-SECURITY-ASSESSMENT.md` §6–§9. This file's single-server design remains under review.



## 10. MVP Deployment Strategy

## 2. Container Architecture

ForgeOps uses Docker Compose to manage independent application and infrastructure containers.

### Application Containers
- API Server
- Worker Runtime

### Infrastructure Containers
- Temporal Server
- PostgreSQL
- Reverse Proxy

### Database Separation
- ForgeOps application data uses its own database.
- Temporal maintains separate persistence storage.

### Container Isolation
- API and Worker run as separate services.
- Both may share the same application image.
- Each service has its own startup command and resource configuration.
- Containers communicate through an internal Docker network.



