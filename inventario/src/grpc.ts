import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

const GRPC_PORT = Number(process.env.GRPC_PORT ?? 50051);

const definicion = protoLoader.loadSync(
    path.join(__dirname, "../proto/inventario.proto"),
    {
        keepCase: true,
        defaults: true
    }
);

const paquete = grpc.loadPackageDefinition(definicion) as any;

interface SolicitudStock {
    sku: string;
}

interface Stock {
    sku: string;
    disponible: number;
}

interface SolicitudReserva {
    sku: string;
    cantidad: number;
    clave: string;
}

interface Reserva {
    sku: string;
    reservado: number;
    restante: number;
}

const esperar = (ms: number) =>
    new Promise<void>((r) => setTimeout(r, ms));

export const caos = { lentas: 0 };

const reservasHechas = new Map<string, Reserva>();

export function iniciarGrpc(
    stock: Map<string, number>,
    retardoMs: number
) {

    // Consultar stock disponible
    async function consultarStock(
        call: grpc.ServerUnaryCall<SolicitudStock, Stock>,
        callback: grpc.sendUnaryData<Stock>
    ) {
        if (retardoMs > 0) {
            await esperar(retardoMs);
        }

        const sku = call.request.sku;
        const disponible = stock.get(sku);

        if (disponible === undefined) {
            callback({
                code: grpc.status.NOT_FOUND,
                details: "SKU no encontrado: " + sku
            }, null);

            return;
        }

        callback(null, { sku, disponible });
    }

    // Reservar productos con idempotencia
    async function reservar(
        call: grpc.ServerUnaryCall<SolicitudReserva, Reserva>,
        callback: grpc.sendUnaryData<Reserva>
    ) {
        const { sku, cantidad, clave } = call.request;

        console.log(
            `[SOLICITUD] SKU: ${sku}, cantidad: ${cantidad}, clave: ${clave}`
        );

        // Simular fallos mediante demoras
        let demora = retardoMs;

        if (caos.lentas > 0) {
            caos.lentas--;
            demora = 3000;

            console.log(
                `[CAOS] Reserva lenta de 3 segundos. Clave: ${clave}`
            );
        }

        if (demora > 0) {
            await esperar(demora);
        }

        // Comprobar si la clave ya fue utilizada
        const previa = clave
            ? reservasHechas.get(clave)
            : undefined;

        if (previa) {

            // Misma clave con diferentes datos
            if (
                previa.sku !== sku ||
                previa.reservado !== cantidad
            ) {
                console.log(
                    `[ALREADY_EXISTS] Clave ${clave} utilizada con otros datos`
                );

                callback({
                    code: grpc.status.ALREADY_EXISTS,
                    details: "La clave de idempotencia ya fue utilizada con otros datos"
                }, null);

                return;
            }

            // Misma clave con los mismos datos
            console.log(
                `[REPLAY] Clave ${clave}: se devuelve la reserva original`
            );

            callback(null, previa);
            return;
        }

        // Validar cantidad
        if (!Number.isInteger(cantidad) || cantidad <= 0) {
            callback({
                code: grpc.status.INVALID_ARGUMENT,
                details: "La cantidad debe ser un entero mayor que 0"
            }, null);

            return;
        }

        // Comprobar existencia del producto
        const disponibleActual = stock.get(sku);

        if (disponibleActual === undefined) {
            callback({
                code: grpc.status.NOT_FOUND,
                details: "SKU no encontrado: " + sku
            }, null);

            return;
        }

        // Comprobar stock suficiente
        if (disponibleActual < cantidad) {
            callback({
                code: grpc.status.FAILED_PRECONDITION,
                details: "Stock insuficiente"
            }, null);

            return;
        }

        // Descontar stock de forma atómica
        const restante = disponibleActual - cantidad;

        stock.set(sku, restante);

        const reserva: Reserva = {
            sku,
            reservado: cantidad,
            restante
        };

        // Guardar reserva junto con su clave
        if (clave) {
            reservasHechas.set(clave, reserva);
        }

        console.log(
            `[RESERVA] ${cantidad} unidades de ${sku}. ` +
            `Restante: ${restante}. Clave: ${clave}`
        );

        callback(null, reserva);
    }

    // Configurar servidor gRPC
    const servidor = new grpc.Server();

    servidor.addService(
        paquete.inventario.Inventario.service,
        {
            ConsultarStock: consultarStock,
            Reservar: reservar
        }
    );

    servidor.bindAsync(
        `0.0.0.0:${GRPC_PORT}`,
        grpc.ServerCredentials.createInsecure(),
        (err) => {
            if (err) throw err;

            console.log(
                "Servidor gRPC de Inventario escuchando en el puerto: " +
                GRPC_PORT
            );
        }
    );
}