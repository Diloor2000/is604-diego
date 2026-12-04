import express, { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import path from "node:path";
import { contarPrimos } from "./calculo";
import { medirLatencia, resumenMetricas } from "./metricas";
import { contarPrimosEnPool, estadoPool } from "./pool";
import { llamarConReintentos, aHttp } from "./inventario-grcp";

const PORT = Number(process.env.PORT ?? 3000);

const INVENTARIO_URL =
    process.env.INVENTARIO_URL ?? "http://localhost:3001";

const INVENTARIO_GRPC =
    process.env.INVENTARIO_GRPC ?? "localhost:50051";

const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 1000);

const REPORTE_N = Number(
    process.env.REPORTE_N ?? 8_000_000
);

// Estructura de un pedido
interface Pedido {
    id: string;
    sku: string;
    cantidad: number;
    clave: string;
    creadoEn: string;
}

// Almacenamiento de pedidos
const pedidos: Pedido[] = [];

// Pedidos completados por clave de idempotencia
const pedidosPorClave = new Map<string, Pedido>();

// Claves que se encuentran procesando
const clavesEnProceso = new Set<string>();

const app = express();

app.use(express.json());
app.use(medirLatencia);

// Verificar estado del servicio
app.get("/health", (_req: Request, res: Response) => {
    res.json({
        status: "ok",
        servicio: "pedidos"
    });
});

// Verificar disponibilidad de Inventario
app.get("/health/ready", async (
    _req: Request,
    res: Response
) => {
    const inicio = performance.now();

    try {
        const r = await fetch(`${INVENTARIO_URL}/health`, {
            signal: AbortSignal.timeout(1000)
        });

        const ms = Math.round(
            performance.now() - inicio
        );

        if (!r.ok) {
            res.status(503).json({
                status: "no-listo",
                inventario: "respondió HTTP " + r.status,
                ms
            });

            return;
        }

        res.json({
            status: "listo",
            inventario: "ok",
            ms
        });

    } catch (error) {

        const ms = Math.round(
            performance.now() - inicio
        );

        const e = error as Error & {
            cause?: { code?: string }
        };

        const motivo = e.name === "TimeoutError"
            ? "timeout: no contestó en 1000ms"
            : "no se pudo conectar (" +
              (e.cause?.code ?? e.message) + ")";

        res.status(503).json({
            status: "no-listo",
            inventario: motivo,
            ms
        });
    }
});

// Listar pedidos registrados
app.get("/pedidos", (_req: Request, res: Response) => {
    res.json(pedidos);
});

// Crear pedido con idempotencia
app.post("/pedidos", async (
    req: Request,
    res: Response
) => {

    const { sku, cantidad } = req.body ?? {};

    // Validar los datos recibidos
    if (
        typeof sku !== "string" ||
        sku.trim() === "" ||
        !Number.isInteger(cantidad) ||
        cantidad <= 0 ||
        cantidad > 2147483647
    ) {
        res.status(400).json({
            error: "SKU o cantidad incorrectos"
        });

        return;
    }

    // Obtener clave enviada por el cliente
    // Si no existe o está vacía, generar una nueva
    const clave =
        req.get("Idempotency-Key")?.trim() ||
        randomUUID();

    console.log(
        `[PEDIDOS] Solicitud: ${sku}, ` +
        `cantidad: ${cantidad}, clave: ${clave}`
    );

    // Comprobar si el pedido ya fue completado
    const pedidoAnterior = pedidosPorClave.get(clave);

    if (pedidoAnterior) {

        // Misma clave con otros datos
        if (
            pedidoAnterior.sku !== sku ||
            pedidoAnterior.cantidad !== cantidad
        ) {

            console.warn(
                `[PEDIDOS 422] Clave ${clave} ` +
                "utilizada con otros datos"
            );

            res.status(422).json({
                error: "IDEMPOTENCY_CONFLICT",
                motivo: "La clave ya fue utilizada con otros datos"
            });

            return;
        }

        // Devolver exactamente el pedido anterior
        console.log(
            `[PEDIDOS REPLAY] Clave ${clave}: ` +
            "se devuelve el pedido existente"
        );

        res.setHeader("Idempotent-Replayed", "true");

        res.status(201).json(pedidoAnterior);

        return;
    }

    // Evitar pedidos simultáneos con la misma clave
    if (clavesEnProceso.has(clave)) {

        console.warn(
            `[PEDIDOS 409] Clave ${clave} en proceso`
        );

        res.status(409).json({
            error: "PEDIDO_EN_PROCESO",
            motivo: "Ya existe una solicitud procesándose con esta clave"
        });

        return;
    }

    // Marcar la clave como ocupada antes de llamar a Inventario
    clavesEnProceso.add(clave);

    const inicio = performance.now();

    try {

        // Reservar mediante gRPC con la clave del cliente
        const reserva = await llamarConReintentos<{
            sku: string;
            reservado: number;
            restante: number;
        }>(
            "Reservar",
            {
                sku,
                cantidad,
                clave
            }
        );

        // Crear el pedido después de confirmar la reserva
        const pedido: Pedido = {
            id: randomUUID(),
            sku,
            cantidad,
            clave,
            creadoEn: new Date().toISOString()
        };

        // Guardar pedido y su clave
        pedidos.push(pedido);

        pedidosPorClave.set(clave, pedido);

        console.log(
            `[PEDIDOS 201] Pedido creado: ${pedido.id}. ` +
            `Clave: ${clave}. ` +
            `Stock restante: ${reserva.restante}`
        );

        res.status(201).json(pedido);

    } catch (error) {

        const duracionMS = Math.round(
            performance.now() - inicio
        );

        const { status, cuerpo } = aHttp(error);

        console.error(
            `[PEDIDOS ${status}] ` +
            `${cuerpo.error}: ${cuerpo.motivo}. ` +
            `Clave: ${clave}`
        );

        res.status(status).json({
            ...cuerpo,
            duracionMS
        });

    } finally {

        // Liberar la clave tanto en éxito como en error
        // Permite recuperar una reserva después de un timeout
        clavesEnProceso.delete(clave);
    }
});

// Leer cantidad de números para los reportes
function leerN(req: Request): number {

    const n = Number(req.query.n ?? REPORTE_N);

    return Number.isInteger(n) &&
        n > 0 &&
        n <= 50_000_000
        ? n
        : REPORTE_N;
}

// Ejecutar reporte mediante un worker
function contarPrimosEnWorker(
    n: number
): Promise<number> {

    return new Promise((resolve, reject) => {

        const archivo = path.join(
            __dirname,
            "worker-reporte.js"
        );

        const w = new Worker(archivo, {
            workerData: { n }
        });

        w.once("message", (primos: number) =>
            resolve(primos)
        );

        w.once("error", reject);
    });
}

// Reporte bloqueante
app.get("/reporte/bloqueante", (
    req: Request,
    res: Response
) => {

    const n = leerN(req);
    const inicio = performance.now();
    const primos = contarPrimos(n);

    const duracionMS = Math.round(
        performance.now() - inicio
    );

    res.json({
        modo: "bloqueando",
        n,
        primos,
        duracionMS
    });
});

// Reporte con worker
app.get("/reporte/worker", async (
    req: Request,
    res: Response
) => {

    const n = leerN(req);
    const inicio = performance.now();

    try {

        const primos = await contarPrimosEnWorker(n);

        const duracionMS = Math.round(
            performance.now() - inicio
        );

        res.json({
            modo: "worker",
            n,
            primos,
            duracionMS
        });

    } catch {

        res.status(500).json({
            error: "Error interno"
        });
    }
});

// Reporte mediante pool de workers
app.get("/reporte/pool", async (
    req: Request,
    res: Response
) => {

    const n = leerN(req);
    const inicio = performance.now();

    try {

        const primos = await contarPrimosEnPool(n);

        const duracionMS = Math.round(
            performance.now() - inicio
        );

        res.json({
            modo: "pool",
            n,
            primos,
            duracionMS
        });

    } catch (error) {

        const e = error as Error;

        if (e.name === "PoolLleno") {

            res.status(503)
                .header("Retry-After", "1")
                .json({
                    error: "Pool lleno",
                    estado: estadoPool()
                });

        } else {

            res.status(500).json({
                error: "Error interno"
            });
        }
    }
});

// Consultar métricas
app.get("/metricas", (
    _req: Request,
    res: Response
) => {

    res.json({
        ...resumenMetricas(),
        pool: estadoPool()
    });
});

// Iniciar servicio
app.listen(PORT, () => {

    console.log(
        "Servicio de Pedidos escuchando en el puerto: " +
        PORT
    );

    console.log(
        "Inventario gRPC: " + INVENTARIO_GRPC
    );

    console.log(
        "Plazo gRPC: " + TIMEOUT_MS + " ms"
    );

});