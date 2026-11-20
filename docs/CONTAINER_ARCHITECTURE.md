Component	                         Responsibilities
API Server	                         User request, authentication, workflow management
Worker Runtime	                     বাস্তবে workflow-এর কাজ execute করা
ForgeOps PostgreSQL	                 User, workflow definitions, execution metadata, audit records
Temporal Server	                     Workflow state, retries, recovery, orchestration
Temporal DB	                         Temporal-এর নিজস্ব persistence data