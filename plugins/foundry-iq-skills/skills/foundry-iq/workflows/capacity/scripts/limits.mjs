// Verified against Microsoft Learn on 2026-12-21, re-checked 2026-12-22 (service limits page ms.date 2026-11-24):
// https://learn.microsoft.com/azure/search/search-limits-quotas-capacity
// https://learn.microsoft.com/azure/search/search-capacity-planning
// Storage and vector values apply to services created after May 17, 2024 in
// higher-capacity regions. Override them for older services or for Israel
// Central, Qatar Central, Spain Central and South India.
export const LIMITS_SOURCE = {
    verified_on: '2026-12-21',
    urls: [
        'https://learn.microsoft.com/azure/search/search-limits-quotas-capacity',
        'https://learn.microsoft.com/azure/search/search-capacity-planning',
    ],
    scope: 'New services (after May 17, 2024) in higher-capacity regions; supply overrides otherwise.',
};

const standardPartitions = [1, 2, 3, 4, 6, 12];

export const DEDICATED = {
    basic: { partitions: [1, 2, 3], max_replicas: 3, max_search_units: 9, storage_gb_per_partition: 15,
        vector_gb_per_partition: 5, max_indexes: 15, max_index_gb: null, max_documents_per_index: 24e9 },
    s1: { partitions: standardPartitions, max_replicas: 12, max_search_units: 36, storage_gb_per_partition: 160,
        vector_gb_per_partition: 35, max_indexes: 50, max_index_gb: null, max_documents_per_index: 24e9 },
    s2: { partitions: standardPartitions, max_replicas: 12, max_search_units: 36, storage_gb_per_partition: 512,
        vector_gb_per_partition: 150, max_indexes: 200, max_index_gb: 1880, max_documents_per_index: 24e9 },
    s3: { partitions: standardPartitions, max_replicas: 12, max_search_units: 36, storage_gb_per_partition: 1024,
        vector_gb_per_partition: 300, max_indexes: 200, max_index_gb: 2340, max_documents_per_index: 24e9 },
    s3hd: { partitions: [1, 2, 3], max_replicas: 12, max_search_units: 36, storage_gb_per_partition: 1024,
        vector_gb_per_partition: 300, max_indexes_per_partition: 1000, max_indexes: 3000, max_index_gb: 100, max_documents_per_index: 2e9 },
    l1: { partitions: standardPartitions, max_replicas: 12, max_search_units: 36, storage_gb_per_partition: 2048,
        vector_gb_per_partition: 150, max_indexes: 10, max_index_gb: null, max_documents_per_index: 288e9 },
    l2: { partitions: standardPartitions, max_replicas: 12, max_search_units: 36, storage_gb_per_partition: 4096,
        vector_gb_per_partition: 300, max_indexes: 10, max_index_gb: null, max_documents_per_index: 576e9 },
};

// Serverless caps apply per index, not per service.
export const SERVERLESS = {
    max_index_gb: 10,
    max_vector_gb_per_index: 3,
    max_query_qps_per_index: 50,
    max_index_requests_per_second_per_index: 5,
    max_indexes: 10000,
};

// Dedicated SLA floors; Serverless has a built-in read/write SLA.
export const SLA_MIN_REPLICAS = { read: 2, read_write: 3 };

export const MAX_DOCS_PER_INDEX_REQUEST = 1000;
