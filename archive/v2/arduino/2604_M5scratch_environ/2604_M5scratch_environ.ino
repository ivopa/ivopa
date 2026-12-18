#include <M5StickCPlus.h>
#include <ArduinoOSCWiFi.h>
#include <Adafruit_BME680.h>

// Credentials live in secrets.h (git-ignored), never in the sketch itself.
// Copy secrets.example.h to secrets.h on a fresh machine.
#ifndef __has_include
#define __has_include(x) 0
#endif
#if __has_include("secrets.h")
#include "secrets.h"
#else
#warning "secrets.h not found - using placeholder credentials"
#define WIFI_SSID     "YOUR_WIFI_SSID"
#define WIFI_PASSWORD "YOUR_WIFI_PASSWORD"
#define OSC_HOST      "192.168.1.12"
#endif

// Timing / tuning
constexpr int      OSC_PORT_SCRATCH     = 8001;
constexpr int      OSC_PORT_ENV         = 8002;
constexpr uint32_t YAW_SEND_INTERVAL_MS = 20;
constexpr uint32_t ENV_SEND_INTERVAL_MS = 5000;
constexpr uint32_t DISPLAY_INTERVAL_MS  = 50;
constexpr uint32_t WIFI_TIMEOUT_MS      = 10000;
constexpr float    YAW_DEADBAND_DPS     = 0.2f;
constexpr float    NORTH_THRESHOLD_DEG  = 3.0f;
constexpr int      BME680_ADDR_PRIMARY  = 0x76;
constexpr int      BME680_ADDR_FALLBACK = 0x77;
constexpr int      GYRO_SAMPLES         = 200;
constexpr uint8_t  SCREEN_BRIGHTNESS    = 7;

Adafruit_BME680 bme;

float gyroBiasZ = 0.0f;
float manualYaw = 0.0f;
uint32_t lastUpdate = 0;
uint32_t lastYawSend = 0;
uint32_t lastEnvSend = 0;
uint32_t lastDisplay = 0;
bool envFound = false;

void calibrateGyro() {
    Serial.println("Calibrating gyro - keep the stick still...");
    M5.Lcd.println("CALIBRATING...");

    float sum = 0.0f;
    for (int i = 0; i < GYRO_SAMPLES; ++i) {
        float gx, gy, gz;
        M5.IMU.getGyroData(&gx, &gy, &gz);
        sum += gz;
        delay(10);
    }
    gyroBiasZ = sum / GYRO_SAMPLES;
}

bool connectToWiFi() {
    WiFi.setAutoReconnect(true);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

    const uint32_t start = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - start < WIFI_TIMEOUT_MS) {
        delay(250);
        Serial.print('.');
    }

    if (WiFi.status() == WL_CONNECTED) {
        Serial.print("\nWiFi connected: ");
        Serial.println(WiFi.localIP());
        return true;
    }

    Serial.println("\nWiFi connection failed - OSC sends wait for reconnect.");
    return false;
}

void updateYaw() {
    float gx, gy, gz;
    M5.IMU.getGyroData(&gx, &gy, &gz);

    const uint32_t now = micros();
    const float dt = static_cast<float>(now - lastUpdate) / 1000000.0f;
    lastUpdate = now;

    float cz = gz - gyroBiasZ;
    if (fabs(cz) < YAW_DEADBAND_DPS) cz = 0.0f;
    manualYaw -= cz * dt;  // Intégration gyro seule : dérive à long terme.

    if (manualYaw >= 360.0f) manualYaw -= 360.0f;
    if (manualYaw < 0.0f) manualYaw += 360.0f;
}

void sendYaw() {
    if (millis() - lastYawSend < YAW_SEND_INTERVAL_MS) return;
    lastYawSend = millis();

    OscWiFi.send(OSC_HOST, OSC_PORT_SCRATCH, "/gyroscratch/yaw", manualYaw);
}

void sendEnvironment() {
    if (!envFound || millis() - lastEnvSend < ENV_SEND_INTERVAL_MS) return;
    lastEnvSend = millis();

    if (!bme.performReading()) return;

    OscWiFi.send(OSC_HOST, OSC_PORT_ENV, "/env/data",
                 static_cast<float>(bme.temperature),
                 static_cast<float>(bme.humidity),
                 static_cast<float>(bme.gas_resistance));
}

void updateDisplay() {
    if (millis() - lastDisplay < DISPLAY_INTERVAL_MS) return;
    lastDisplay = millis();

    // Vert près du nord, sinon flèche indiquant le sens de rotation.
    const char* arrow = " ";
    if (manualYaw > NORTH_THRESHOLD_DEG && manualYaw <= 180.0f) {
        arrow = "<";
        M5.Lcd.setTextColor(WHITE, BLACK);
    } else if (manualYaw > 180.0f && manualYaw < 360.0f - NORTH_THRESHOLD_DEG) {
        arrow = ">";
        M5.Lcd.setTextColor(WHITE, BLACK);
    } else {
        M5.Lcd.setTextColor(GREEN, BLACK);
    }

    M5.Lcd.setCursor(50, 45);
    M5.Lcd.setTextSize(5);
    M5.Lcd.printf("%03.0f%s ", manualYaw, arrow);
}

void setup() {
    M5.begin(true, true, true);
    setCpuFrequencyMhz(80);  // Économie d'énergie : 80 MHz après l'init.
    Serial.begin(115200);

    M5.IMU.Init();
    M5.Axp.ScreenBreath(SCREEN_BRIGHTNESS);
    M5.Lcd.setRotation(3);

    // M5.begin() a déjà démarré le bus I2C (GPIO 32/33).
    envFound = bme.begin(BME680_ADDR_PRIMARY, &Wire) ||
               bme.begin(BME680_ADDR_FALLBACK, &Wire);
    if (envFound) {
        bme.setGasHeater(320, 150);
    } else {
        Serial.println("BME680 not found - environment OSC disabled.");
    }

    calibrateGyro();
    connectToWiFi();

    lastUpdate = micros();
}

void loop() {
    M5.update();
    OscWiFi.update();

    if (M5.BtnA.wasPressed()) manualYaw = 0.0f;

    updateYaw();

    if (WiFi.status() == WL_CONNECTED) {
        sendYaw();
        sendEnvironment();
    }

    updateDisplay();
}
