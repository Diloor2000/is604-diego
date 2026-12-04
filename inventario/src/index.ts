import express, { Request, Response } from "express";
import { iniciarGrpc, caos } from "./grpc";

const PORT = Number(process.env.PORT ?? 3001);
const RETARDO_MS = Number(process.env.RETARDO_MS ?? 500);

// Stock inicial de productos
const stock = new Map<string, number>([
    ["Laptop-14", 5],
    ["MOUSE-USB", 40],
    ["LOOR-USB", 25],
    ["Teclado-ES", 12],
    ["Monitor-24", 0]
]);

const esperar = (ms: number) =>
    new Promise<void>((r) => setTimeout(r, ms));

const app = express();
app.use(express.json());

// Verificar el estado del servicio
app.get("/health", (_req: Request, res: Response) => {
    res.json({
        status: "ok",
        servicio: "inventario"
    });
});

// Configurar fallos provocados
app.post("/caos", (req: Request, res: Response) => {
    caos.lentas = Number(req.query.lentas ?? 1);

    res.json({
        lentas: caos.lentas
    });
});

// Consultar stock de un producto
app.get("/stock/:sku", async (
    req: Request<{ sku: string }>,
    res: Response
) => {
    if (RETARDO_MS > 0) {
        await esperar(RETARDO_MS);
    }

    const disponible = stock.get(req.params.sku);

    if (disponible === undefined) {
        res.status(404).json({
            error: "sku no encontrado " + req.params.sku
        });
        return;
    }

    res.json({
        sku: req.params.sku,
        disponible
    });
});

// Reservar stock mediante HTTP
app.post("/stock/:sku/reservar", async (
    req: Request<{ sku: string }>,
    res: Response
) => {
    const { cantidad } = req.body ?? {};

    if (!Number.isInteger(cantidad) || cantidad <= 0) {
        res.status(400).json({
            error: "cantidad debe ser un entero mayor que 0"
        });
        return;
    }

    // El retardo ocurre antes de descontar
    if (RETARDO_MS > 0) {
        await esperar(RETARDO_MS);
    }

    // Comprobar y descontar en una sola operación
    const sku = req.params.sku;
    const disponible = stock.get(sku);

    if (disponible === undefined) {
        res.status(404).json({
            error: "sku no encontrado " + sku
        });
        return;
    }

    if (disponible < cantidad) {
        res.status(409).json({
            error: "stock insuficiente",
            sku,
            disponible,
            solicitado: cantidad
        });
        return;
    }

    const restante = disponible - cantidad;

    stock.set(sku, restante);

    res.json({
        sku,
        reservado: cantidad,
        restante
    });
});

// Iniciar servidor HTTP
app.listen(PORT, () => {
    console.log(
        "Servicio de Inventario escuchando en el puerto: " +
        PORT + " | Retardo: " + RETARDO_MS + " ms"
    );
});

// Iniciar servidor gRPC
iniciarGrpc(stock, RETARDO_MS);