import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

const INVENTARIO_GRPC =
    process.env.INVENTARIO_GRPC ?? "localhost:50051";

const PLAZO_MS = Number(process.env.TIMEOUT_MS ?? 1000);

// Cargar el contrato gRPC
const definicion = protoLoader.loadSync(
    path.join(__dirname, "../proto/inventario.proto"),
    {
        keepCase: true,
        defaults: true
    }
);

const paquete = grpc.loadPackageDefinition(definicion) as any;

// Crear cliente gRPC
const inventario = new paquete.inventario.Inventario(
    INVENTARIO_GRPC,
    grpc.credentials.createInsecure()
);

// Realizar una llamada gRPC
export function llamar<T>(
    metodo: string,
    peticion: object
): Promise<T> {
    return new Promise((resolve, reject) => {

        const plazo = new Date(Date.now() + PLAZO_MS);

        inventario[metodo](
            peticion,
            { deadline: plazo },
            (err: grpc.ServiceError | null, respuesta: T) => {

                if (err) {
                    reject(err);
                } else {
                    resolve(respuesta);
                }
            }
        );
    });
}

// Errores que permiten realizar reintentos
const REINTENTABLES = [
    grpc.status.UNAVAILABLE,
    grpc.status.DEADLINE_EXCEEDED
];

const esperar = (ms: number) =>
    new Promise<void>((r) => setTimeout(r, ms));

// Realizar llamadas con un máximo de tres intentos
export async function llamarConReintentos<T>(
    metodo: string,
    peticion: object,
    intentos = 3
): Promise<T> {

    for (let intento = 1; ; intento++) {

        try {
            console.log(
                `[pedidos] ${metodo}: intento ${intento}/${intentos}`
            );

            return await llamar<T>(metodo, peticion);

        } catch (e) {

            const err = e as grpc.ServiceError;

            // No reintentar errores definitivos
            if (
                !REINTENTABLES.includes(err.code) ||
                intento === intentos
            ) {
                throw e;
            }

            // Espera exponencial con jitter
            const tope = 200 * 2 ** (intento - 1);

            const espera = Math.round(
                tope / 2 + Math.random() * (tope / 2)
            );

            console.warn(
                `[pedidos] Intento ${intento} de ${metodo}: ` +
                `${grpc.status[err.code]}; ` +
                `reintento en ${espera} ms`
            );

            await esperar(espera);
        }
    }
}

// Equivalencias entre códigos gRPC y HTTP
const HTTP_DE: Record<number, number> = {
    [grpc.status.INVALID_ARGUMENT]: 400,
    [grpc.status.NOT_FOUND]: 404,
    [grpc.status.FAILED_PRECONDITION]: 409,
    [grpc.status.ALREADY_EXISTS]: 422,
    [grpc.status.UNAVAILABLE]: 503,
    [grpc.status.DEADLINE_EXCEEDED]: 504
};

// Convertir errores gRPC a respuestas HTTP
export function aHttp(e: unknown) {

    const err = e as grpc.ServiceError;

    if (typeof err.code !== "number") {
        return {
            status: 500,
            cuerpo: {
                error: "ERROR_INTERNO",
                motivo: String(e)
            }
        };
    }

    return {
        status: HTTP_DE[err.code] ?? 502,
        cuerpo: {
            error: grpc.status[err.code],
            motivo: err.details
        }
    };
}