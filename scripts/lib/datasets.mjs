// Datasets of the open-data portal data.mos.ru that the database is built from.
//
// The IDs are pinned as a constant on purpose: searching the portal catalog programmatically
// is unusable — the $search parameter is ignored (the whole catalog comes back), and
// $filter=contains(Caption,'…') answers HTTP 400. So the datasets were found manually once
// (the whole catalog is 1248 datasets) and are only verified here:
//   GET https://apidata.mos.ru/v1/datasets/{id}?api_key=…
// If some ID stopped answering, the dataset moved — search the catalog again.
//
// Coordinates come from dataset 624: datasets 1488 and 2278 have ContainsGeodata=false,
// that is they hold no geometry at all (the GeoJSON export of these datasets gives no coordinates).

export const DATASETS = [
  {
    id: 1488,
    role: "stations",
    caption: "Станции Московского метрополитена",
    note: "List of stations: status, administrative area, district, links to MCD/railway stations/aeroexpress.",
  },
  {
    id: 2278,
    role: "lines",
    caption: "Линии Московского метрополитена",
    note: "List of lines: number and status.",
  },
  {
    id: 624,
    role: "vestibules",
    caption: "Входы и выходы вестибюлей станций Московского метрополитена",
    note: "Vestibule points with the Latitude_WGS84/Longitude_WGS84 columns — the source of coordinates.",
  },
  {
    id: 63026,
    role: "noOwnEntrances",
    caption: "Станции Московского метрополитена, не имеющие собственных входов и выходов",
    note: "Diagnostics of the gaps in dataset 624 only; not part of the built dataset.",
  },
];

/** Outside the main scope, but found while surveying the catalog — useful for an extension. */
export const RESERVED_DATASETS = [
  { id: 62841, caption: "Станции Московской монорельсовой транспортной системы", note: "6 stations, line 13." },
  { id: 62888, caption: "Станции Московских центральных диаметров", note: "MCD-1…4 only, no MCC." },
  { id: 62207, caption: "Входы и выходы станций Московских центральных диаметров" },
];

export const PAGE_SIZE = 1000;

export const datasetByRole = (role) => DATASETS.find((d) => d.role === role);
