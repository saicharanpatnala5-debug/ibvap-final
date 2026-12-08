package com.ibvap.core;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.ibvap.core.controller.AuthController;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.ActiveProfiles;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
class Stage8AuthAndSecurityTest {

    @LocalServerPort
    private int port;

    @Autowired
    private ObjectMapper objectMapper;

    private final HttpClient http = HttpClient.newHttpClient();

    private HttpResponse<String> postJson(String path, String jsonBody) throws Exception {
        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create("http://localhost:" + port + path))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(jsonBody))
                .build();
        return http.send(req, HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> get(String path, String bearerToken) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder()
                .uri(URI.create("http://localhost:" + port + path))
                .GET();
        if (bearerToken != null) {
            builder.header("Authorization", "Bearer " + bearerToken);
        }
        return http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    @Test
    void rejectsUnknownUsersWrongPasswordsPlaintextHashesAndUnauthenticatedMeCalls() throws Exception {
        // 1. Plaintext hash storage must never validate
        assertFalse(AuthController.verifyPassword("secret123", "secret123"));

        // 2. Empty JSON body / missing credentials rejected
        HttpResponse<String> emptyLogin = postJson("/api/auth/login", "{}");
        assertEquals(401, emptyLogin.statusCode());

        // 3. Unknown username rejected (no bypass into ADMIN/OPERATOR)
        HttpResponse<String> unknownLogin = postJson(
                "/api/auth/login",
                objectMapper.writeValueAsString(Map.of("username", "unknown_attacker", "password", "anything"))
        );
        assertEquals(401, unknownLogin.statusCode());

        // 4. Wrong password for valid user rejected
        HttpResponse<String> wrongPass = postJson(
                "/api/auth/login",
                objectMapper.writeValueAsString(Map.of("username", "admin", "password", "wrongpass"))
        );
        assertEquals(401, wrongPass.statusCode());

        // 5. /api/auth/me without Bearer token or with fake token rejected
        HttpResponse<String> anonMe = get("/api/auth/me", null);
        assertEquals(401, anonMe.statusCode());
        HttpResponse<String> fakeMe = get("/api/auth/me", "forged-token-123");
        assertEquals(401, fakeMe.statusCode());

        // 6. Valid login issues verified session token accepted by /api/auth/me
        HttpResponse<String> validLogin = postJson(
                "/api/auth/login",
                objectMapper.writeValueAsString(Map.of("username", "operator", "password", "operator123"))
        );
        assertEquals(200, validLogin.statusCode());
        Map<?, ?> loginBody = objectMapper.readValue(validLogin.body(), Map.class);
        assertEquals("OPERATOR", loginBody.get("role"));
        String token = (String) loginBody.get("token");
        assertNotNull(token);
        assertFalse(token.isBlank());

        HttpResponse<String> meResp = get("/api/auth/me", token);
        assertEquals(200, meResp.statusCode());
        Map<?, ?> meBody = objectMapper.readValue(meResp.body(), Map.class);
        assertEquals("operator", meBody.get("username"));
    }
}
