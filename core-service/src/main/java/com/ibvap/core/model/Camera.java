package com.ibvap.core.model;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.persistence.*;
import java.time.Instant;

@Entity
@Table(name = "cameras")
public class Camera {
    @Id
    private String id;
    private String name;
    private String location;
    private String streamUrl;
    private String status; // ONLINE, OFFLINE, ALERT
    private double fps;
    private String resolution;
    @JsonProperty("isTestFixture")
    @Access(AccessType.FIELD)
    @Column(name = "is_test_fixture")
    private Boolean isTestFixture = Boolean.FALSE;
    @Access(AccessType.FIELD)
    @Column(name = "archived")
    private Boolean archived = Boolean.FALSE;
    @Column(name = "source_origin")
    private String sourceOrigin;
    private Instant createdAt;

    public Camera() {
        this.createdAt = Instant.now();
        this.status = "ONLINE";
        this.fps = 30.0;
        this.resolution = "1920x1080";
        this.isTestFixture = Boolean.FALSE;
        this.archived = Boolean.FALSE;
    }

    public Camera(String id, String name, String location, String streamUrl) {
        this();
        this.id = id;
        this.name = name;
        this.location = location;
        this.streamUrl = streamUrl;
    }

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }

    public String getName() { return name; }
    public void setName(String name) { this.name = name; }

    public String getLocation() { return location; }
    public void setLocation(String location) { this.location = location; }

    public String getStreamUrl() { return streamUrl; }
    public void setStreamUrl(String streamUrl) { this.streamUrl = streamUrl; }

    public String getStatus() { return status; }
    public void setStatus(String status) { this.status = status; }

    public double getFps() { return fps; }
    public void setFps(double fps) { this.fps = fps; }

    public String getResolution() { return resolution; }
    public void setResolution(String resolution) { this.resolution = resolution; }

    @JsonProperty("isTestFixture")
    public boolean isTestFixture() { return Boolean.TRUE.equals(isTestFixture); }
    @JsonProperty("isTestFixture")
    public void setTestFixture(boolean testFixture) { this.isTestFixture = testFixture; }

    public boolean isArchived() { return Boolean.TRUE.equals(archived); }
    public void setArchived(boolean archived) { this.archived = archived; }

    public String getSourceOrigin() { return sourceOrigin; }
    public void setSourceOrigin(String sourceOrigin) { this.sourceOrigin = sourceOrigin; }

    public Instant getCreatedAt() { return createdAt; }
    public void setCreatedAt(Instant createdAt) { this.createdAt = createdAt; }
}
