/**
 * Seed de la ruta de demostración: 3 paquetes listos para planificar.
 *
 * Registra tres guías con direcciones reales del dataset OSM de El Prado–Alto
 * Prado y las clasifica (NORTH / N-PRADO). Quedan CLASSIFIED y aptas para rutas,
 * de modo que el coordinador solo necesita ir a Planificación y crear la ruta.
 *
 * Pasa por la API HTTP del backend (registro, geocodificación y clasificación
 * usan los mismos casos de uso que la interfaz), por eso el backend debe estar
 * en ejecución y PACKAGE_GEOCODING_MAPPING_JSON debe estar configurada. No toca
 * la base de datos directamente y es idempotente: repetirlo no duplica guías.
 *
 * Uso (desde la raíz del repositorio):
 *   docker compose exec backend npm run build
 *   docker compose exec backend npm run demo:seed:route
 */
import { DEMO_CREDENTIALS, DEMO_IDS } from './demo-config';

const API_BASE = process.env.DEMO_API_URL ?? 'http://localhost:3000/api/v1';
// La política CSRF de la API acepta un origen igual al Host de la petición (o uno
// de la lista permitida), así que por defecto se usa el origen de la propia API.
const ORIGIN = process.env.DEMO_ORIGIN ?? new URL(API_BASE).origin;
const MUNICIPALITY_CODE = '08001';

/**
 * Direcciones presentes en el dataset OSM demo. Van de sur a norte-oriente
 * (~900 m en total) para que el recorrido se lea bien en el mapa. Todas caen
 * dentro de un mismo clúster con el radio de agrupación por defecto (2500 m).
 */
export const DEMO_ROUTE_PACKAGES = [
  {
    trackingCode: 'DEMO-RUTA-1',
    address: 'CALLE 70 # 50-36',
    weightKg: '1.5',
  },
  {
    trackingCode: 'DEMO-RUTA-2',
    address: 'CALLE 72 # 56-86',
    weightKg: '2',
  },
  {
    trackingCode: 'DEMO-RUTA-3',
    address: 'CALLE 74 # 61-16',
    weightKg: '3',
  },
] as const;

interface PackageSummary {
  readonly id: string;
  readonly trackingCode: string;
  readonly state: string;
  readonly address: string;
}

interface PackageDetail extends PackageSummary {
  readonly geocoding?: {
    readonly status: string;
    readonly eligibility: string;
    readonly unsuitabilityReason: string | null;
  };
}

class DemoApi {
  private cookie = '';

  async login(): Promise<void> {
    const response = await this.request('POST', '/auth/login', {
      slug: DEMO_CREDENTIALS.tenantSlug,
      email: DEMO_CREDENTIALS.adminEmail,
      password: DEMO_CREDENTIALS.password,
    });
    const cookies = response.headers.getSetCookie();
    const session = cookies.find((value) => value.startsWith('sls_session='));
    if (!session) {
      throw new Error('El login no devolvió la cookie de sesión sls_session');
    }
    this.cookie = session.split(';')[0];
  }

  async get<T>(path: string): Promise<T> {
    const response = await this.request('GET', path);
    return (await response.json()) as T;
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    const response = await this.request('POST', path, body);
    return (await response.json()) as T;
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(
        `${method} ${path} respondió ${response.status}: ${detail.slice(0, 300)}`,
      );
    }
    return response;
  }
}

async function seedDemoRoute(): Promise<void> {
  const api = new DemoApi();
  await api.login();

  const existing = await api.get<PackageSummary[]>('/packages');
  const results: Array<{
    trackingCode: string;
    address: string;
    state: string;
    geocoding: string;
    action: string;
  }> = [];

  for (const item of DEMO_ROUTE_PACKAGES) {
    let current = existing.find((p) => p.trackingCode === item.trackingCode);
    let action = 'ya existía';

    if (!current) {
      await api.post('/packages', {
        trackingCode: item.trackingCode,
        address: { text: item.address, municipalityCode: MUNICIPALITY_CODE },
        shipmentTypeId: DEMO_IDS.shipmentTypeId,
        weightKg: item.weightKg,
        lengthCm: '30',
        widthCm: '20',
        heightCm: '15',
        priority: 'NORMAL',
      });
      const refreshed = await api.get<PackageSummary[]>('/packages');
      current = refreshed.find((p) => p.trackingCode === item.trackingCode);
      if (!current) {
        throw new Error(`No se encontró ${item.trackingCode} tras registrarla`);
      }
      action = 'registrada';
    }

    if (current.state === 'REGISTERED') {
      await api.post(`/packages/${current.id}/classify`, {
        zoneId: DEMO_IDS.zoneId,
        sectorId: DEMO_IDS.sectorId,
      });
      action = `${action} y clasificada`;
    }

    const detail = await api.get<PackageDetail>(`/packages/${current.id}`);
    const eligible = detail.geocoding?.eligibility === 'ELIGIBLE';
    results.push({
      trackingCode: item.trackingCode,
      address: item.address,
      state: detail.state,
      geocoding: `${detail.geocoding?.status ?? '?'} / ${detail.geocoding?.eligibility ?? '?'}`,
      action,
    });
    if (!eligible && detail.state === 'CLASSIFIED') {
      throw new Error(
        `${item.trackingCode} (${item.address}) no es apta para rutas: ` +
          `${detail.geocoding?.status} ${detail.geocoding?.unsuitabilityReason ?? ''}. ` +
          'Revisa que PACKAGE_GEOCODING_MAPPING_JSON esté configurada (docs/demo/mvp-demo.md).',
      );
    }
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        status: 'DEMO_ROUTE_SEED_READY',
        tenantSlug: DEMO_CREDENTIALS.tenantSlug,
        packages: results,
        nextStep:
          'En Planificación elige una fecha futura, ventana, zona NORTH, el depósito y dataset OSM demo, ' +
          'selecciona DEMO-RUTA-1/2/3 y pulsa "Planificar y asignar rutas". ' +
          'Necesitas una pareja vehículo-mensajero libre (una ruta IN_PROGRESS ocupa la suya).',
      },
      null,
      2,
    )}\n`,
  );
}

if (require.main === module) {
  seedDemoRoute().catch((error: unknown) => {
    process.stderr.write(
      `Demo route seed failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
