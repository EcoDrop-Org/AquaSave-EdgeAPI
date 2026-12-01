import * as mqtt from 'mqtt';
import type { MqttClient } from 'mqtt';

type MessageHandler = (topic: string, payload: string) => void;

export type MqttBrokerOptions = {
  clientId?: string;
  username?: string;
  password?: string;
  rejectUnauthorized?: boolean;
};

/**
 * Infraestructura: cliente del broker MQTT (Mosquitto / HiveMQ Cloud).
 *
 * Soporta suscripciones con comodines (`+`): cada mensaje entrante se
 * despacha a los handlers cuyo patron coincida con el topico, pasandoles el
 * topico real (para poder extraer el deviceId).
 */
export class MqttBrokerClient {
  private client!: MqttClient;
  private readonly subscriptions = new Map<string, MessageHandler>();

  /** El primer connect resuelve/rechaza; luego mqtt.js reconecta solo. */
  private settled = false;

  constructor(
    private readonly brokerUrl: string,
    private readonly options: MqttBrokerOptions = {},
  ) {}

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const clientId = this.options.clientId ?? `aquasave-edge-${Date.now()}`;
      console.log(`[MQTT] Conectando a ${this.brokerUrl} como ${clientId} ...`);

      this.client = mqtt.connect(this.brokerUrl, {
        clientId,
        // Sesion persistente: el broker conserva las suscripciones QoS 1 y
        // reencola lo publicado mientras el edge estuvo caido, en lugar de
        // perder comandos y telemetria en cada reconexion.
        clean: false,
        reconnectPeriod: 5_000,
        connectTimeout: 30_000,
        username: this.options.username,
        password: this.options.password,
        rejectUnauthorized: this.options.rejectUnauthorized,
      });

      this.client.on('connect', () => {
        console.log('[MQTT] Conectado al broker.');
        // Tras una reconexion hay que volver a suscribirse: con clean:false
        // el broker deberia recordarlo, pero HiveMQ Cloud puede expirar la
        // sesion y entonces el edge quedaria conectado y sordo.
        this.resubscribeAll();
        this.settled = true;
        resolve();
      });

      this.client.on('error', (err) => {
        console.error('[MQTT] Error de conexion:', err.message);
        // Solo el fallo del PRIMER connect es fatal (credenciales/URL mal).
        // Despues, un error es una caida de red: mqtt.js reintenta solo y
        // tumbar el proceso dejaria el puente muerto hasta un deploy.
        if (!this.settled) {
          this.settled = true;
          reject(err);
        }
      });

      this.client.on('message', (topic: string, messageBuffer: Buffer) => {
        const payload = messageBuffer.toString();
        let handled = false;
        for (const [pattern, handler] of this.subscriptions) {
          if (topicMatches(pattern, topic)) {
            handler(topic, payload);
            handled = true;
          }
        }
        if (!handled) {
          console.warn(`[MQTT] Sin handler para el topico: ${topic}`);
        }
      });

      this.client.on('offline', () =>
        console.warn('[MQTT] Cliente offline — broker inalcanzable.'),
      );
      this.client.on('reconnect', () =>
        console.log('[MQTT] Reintentando conexion...'),
      );
    });
  }

  /**
   * Registra el handler y pide la suscripcion al broker. El handler se guarda
   * de inmediato (no en el callback) para no perder mensajes que lleguen
   * entre el SUBSCRIBE y su confirmacion.
   */
  subscribe(topicPattern: string, handler: MessageHandler): void {
    this.subscriptions.set(topicPattern, handler);
    this.sendSubscribe(topicPattern);
  }

  private resubscribeAll(): void {
    for (const pattern of this.subscriptions.keys()) {
      this.sendSubscribe(pattern);
    }
  }

  private sendSubscribe(topicPattern: string): void {
    this.client.subscribe(topicPattern, { qos: 1 }, (err) => {
      if (err) {
        console.error(
          `[MQTT] Fallo al suscribirse a ${topicPattern}:`,
          err.message,
        );
      } else {
        console.log(`[MQTT] Suscrito: ${topicPattern}`);
      }
    });
  }

  publish(topic: string, payload: string): void {
    this.client.publish(topic, payload, { qos: 1 }, (err) => {
      if (err) {
        console.error(`[MQTT] Error publicando en ${topic}:`, err.message);
      } else {
        console.log(`[MQTT] Publicado en ${topic}: ${payload}`);
      }
    });
  }
}

/** Coincidencia de topicos MQTT con comodines `+` (un nivel) y `#` (resto). */
const topicMatches = (pattern: string, topic: string): boolean => {
  const patternParts = pattern.split('/');
  const topicParts = topic.split('/');

  for (let i = 0; i < patternParts.length; i++) {
    const part = patternParts[i];
    if (part === '#') return true;
    if (topicParts[i] === undefined) return false;
    if (part !== '+' && part !== topicParts[i]) return false;
  }

  return patternParts.length === topicParts.length;
};
