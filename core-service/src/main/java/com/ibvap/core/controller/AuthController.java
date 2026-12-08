package com.ibvap.core.controller;

import com.ibvap.core.model.AuthDto;
import com.ibvap.core.model.User;
import com.ibvap.core.repository.UserRepository;
import com.ibvap.core.service.AuditService;
import jakarta.annotation.PostConstruct;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.web.bind.annotation.*;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.HexFormat;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

@RestController
@RequestMapping("/api/auth")
public class AuthController {
    private static final BCryptPasswordEncoder BCRYPT = new BCryptPasswordEncoder(10);
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();
    private static final long SESSION_TTL_SEC = 12 * 3600L;

    private record SessionRecord(AuthDto.UserProfile profile, Instant expiresAt) {}

    private final UserRepository userRepository;
    private final AuditService auditService;
    private final Map<String, SessionRecord> activeSessions = new ConcurrentHashMap<>();

    @Autowired(required = false)
    public AuthController(UserRepository userRepository, AuditService auditService) {
        this.userRepository = userRepository;
        this.auditService = auditService;
    }

    public AuthController(AuditService auditService) {
        this(null, auditService);
    }

    public static String hashPassword(String rawPassword) {
        if (rawPassword == null) return null;
        return BCRYPT.encode(rawPassword);
    }

    public static String hashPassword(String rawPassword, String salt) {
        return hashPassword(rawPassword);
    }

    public static boolean verifyPassword(String rawPassword, String storedHash) {
        if (storedHash == null || rawPassword == null || rawPassword.isEmpty()) return false;
        if (storedHash.startsWith("$2a$") || storedHash.startsWith("$2b$") || storedHash.startsWith("$2y$")) {
            return BCRYPT.matches(rawPassword, storedHash);
        }
        if (storedHash.startsWith("sha256$")) {
            String[] parts = storedHash.split("\\$");
            if (parts.length == 3) {
                String salt = parts[1];
                try {
                    MessageDigest md = MessageDigest.getInstance("SHA-256");
                    md.update(salt.getBytes(StandardCharsets.UTF_8));
                    byte[] bytes = md.digest(rawPassword.getBytes(StandardCharsets.UTF_8));
                    String computed = "sha256$" + salt + "$" + HexFormat.of().formatHex(bytes);
                    return MessageDigest.isEqual(
                            computed.getBytes(StandardCharsets.UTF_8),
                            storedHash.getBytes(StandardCharsets.UTF_8)
                    );
                } catch (NoSuchAlgorithmException e) {
                    return false;
                }
            }
        }
        // Reject unhashed plaintext password storage
        return false;
    }

    @PostConstruct
    public void initUsers() {
        if (userRepository == null) {
            return;
        }
        if (userRepository.count() == 0) {
            String adminPass = System.getenv("ADMIN_PASSWORD") != null && !System.getenv("ADMIN_PASSWORD").isBlank()
                    ? System.getenv("ADMIN_PASSWORD").trim() : "admin123";
            String operatorPass = System.getenv("OPERATOR_PASSWORD") != null && !System.getenv("OPERATOR_PASSWORD").isBlank()
                    ? System.getenv("OPERATOR_PASSWORD").trim() : "operator123";

            User admin = new User("usr-admin", "admin", hashPassword(adminPass), "ADMIN", "System Administrator");
            User operator = new User("usr-operator", "operator", hashPassword(operatorPass), "OPERATOR", "Security Operator");
            userRepository.save(admin);
            userRepository.save(operator);
            auditService.log("system", "INITIALIZE_USERS", "AUTH", "admin,operator", Map.of("hashing", "BCrypt-10"));
        } else {
            for (User existingUser : userRepository.findAll()) {
                String hash = existingUser.getPasswordHash();
                if (hash != null && !hash.startsWith("$2a$") && !hash.startsWith("$2b$") && !hash.startsWith("$2y$")) {
                    auditService.log("system", "LEGACY_PASSWORD_DETECTED", "AUTH", existingUser.getUsername(),
                            Map.of("action", "scheduled_migration_on_next_login"));
                }
            }
        }
    }

    @PostMapping("/login")
    public ResponseEntity<?> login(@RequestBody(required = false) AuthDto.LoginRequest request) {
        if (request == null || request.getUsername() == null || request.getUsername().isBlank()
                || request.getPassword() == null || request.getPassword().isEmpty()) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(Map.of("error", "Username and password are required"));
        }

        String username = request.getUsername().trim();
        String password = request.getPassword();

        String role;
        String userId;

        if (userRepository != null) {
            Optional<User> userOpt = userRepository.findByUsername(username);
            if (userOpt.isEmpty()) {
                auditService.log(username, "LOGIN_FAILED", "AUTH", username, Map.of("reason", "unknown_user"));
                return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(Map.of("error", "Invalid credentials"));
            }

            User user = userOpt.get();
            if (!verifyPassword(password, user.getPasswordHash())) {
                auditService.log(username, "LOGIN_FAILED", "AUTH", username, Map.of("reason", "invalid_password"));
                return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(Map.of("error", "Invalid credentials"));
            }

            // Upgrade legacy sha256 hash to BCrypt transparently upon verified login
            String stored = user.getPasswordHash();
            if (stored != null && !stored.startsWith("$2a$") && !stored.startsWith("$2b$") && !stored.startsWith("$2y$")) {
                user.setPasswordHash(hashPassword(password));
                userRepository.save(user);
                auditService.log(username, "MIGRATE_PASSWORD_BCRYPT", "AUTH", user.getId(), Map.of("engine", "BCrypt-10"));
            }

            role = user.getRole();
            userId = user.getId();
        } else {
            String adminPass = System.getenv("ADMIN_PASSWORD") != null && !System.getenv("ADMIN_PASSWORD").isBlank()
                    ? System.getenv("ADMIN_PASSWORD").trim() : "admin123";
            String operatorPass = System.getenv("OPERATOR_PASSWORD") != null && !System.getenv("OPERATOR_PASSWORD").isBlank()
                    ? System.getenv("OPERATOR_PASSWORD").trim() : "operator123";
            if ("admin".equals(username) && adminPass.equals(password)) {
                role = "ADMIN";
                userId = "usr-admin";
            } else if ("operator".equals(username) && operatorPass.equals(password)) {
                role = "OPERATOR";
                userId = "usr-operator";
            } else {
                auditService.log(username, "LOGIN_FAILED", "AUTH", username, Map.of("reason", "invalid_credentials"));
                return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(Map.of("error", "Invalid credentials"));
            }
        }

        byte[] raw = new byte[24];
        SECURE_RANDOM.nextBytes(raw);
        String token = "ibvap_" + HexFormat.of().formatHex(raw);
        AuthDto.UserProfile profile = new AuthDto.UserProfile(userId, username, role, token);
        if (activeSessions.size() > 1000) {
            Instant now = Instant.now();
            activeSessions.entrySet().removeIf(e -> e.getValue().expiresAt().isBefore(now));
        }
        activeSessions.put(token, new SessionRecord(profile, Instant.now().plusSeconds(SESSION_TTL_SEC)));

        auditService.log(username, "LOGIN", "AUTH", username, Map.of("role", role));
        return ResponseEntity.ok(profile);
    }

    @GetMapping("/me")
    public ResponseEntity<?> me(@RequestHeader(value = "Authorization", required = false) String auth) {
        if (auth == null || !auth.startsWith("Bearer ")) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(Map.of("error", "Authentication token required"));
        }
        String token = auth.substring(7).trim();
        SessionRecord rec = activeSessions.get(token);
        if (rec == null || rec.expiresAt().isBefore(Instant.now())) {
            activeSessions.remove(token);
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(Map.of("error", "Invalid or expired session token"));
        }
        return ResponseEntity.ok(rec.profile());
    }
}
